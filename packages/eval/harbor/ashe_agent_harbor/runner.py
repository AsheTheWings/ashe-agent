"""Managed Harbor evaluation launcher pairing UnixLlmBridge with `harbor run` and scorecards."""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path
from typing import Any, Sequence

import toml
from harbor.models.task.config import TaskConfig

from .bridge import (
    DEFAULT_UPSTREAM_TIMEOUT_SEC,
    BridgeError,
    UnixLlmBridge,
    read_owner_only_secret,
    write_owner_only_secret,
)

_PACKAGE_ROOT = Path(__file__).resolve().parents[1]
_NO_NETWORK_COMPOSE = _PACKAGE_ROOT / "compose" / "no-network.yaml"
_EVAL_CLI_PATH = Path(__file__).resolve().parents[2] / "src" / "cli.ts"
_CONTAINER_SOCKET_DIR = "/run/ashe-llm"
_CONTAINER_SOCKET_PATH = f"{_CONTAINER_SOCKET_DIR}/llm.sock"
_STRIPPED_ENV_KEYS = frozenset({
    "OPENAI_API_KEY",
    "ASHE_AGENT_EVAL_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_BASE",
})


def _resolve_harbor_bin() -> str:
    sibling = Path(sys.executable).resolve().parent / "harbor"
    if sibling.is_file():
        return str(sibling)
    found = shutil.which("harbor")
    if found:
        return found
    raise FileNotFoundError("harbor executable not found in active environment")


def _patch_network_table(parent: dict[str, Any], key: str, mode: str, *, create: bool) -> None:
    section = parent.get(key)
    if section is None:
        if not create:
            return
        section = {}
        parent[key] = section
    if not isinstance(section, dict):
        raise ValueError(f"task.toml [{key}] must be a table")
    section["network_mode"] = mode
    section.pop("allowed_hosts", None)


def patch_task_toml_agent_offline(raw_toml: str) -> str:
    """Rewrite a Harbor `task.toml` so `[agent]` (and any per-step agent) has no network while `[verifier]` stays public."""
    data = tomllib.loads(raw_toml)
    _patch_network_table(data, "agent", "no-network", create=True)
    _patch_network_table(data, "verifier", "public", create=True)
    steps = data.get("steps")
    if isinstance(steps, list):
        for step in steps:
            if not isinstance(step, dict):
                continue
            _patch_network_table(step, "agent", "no-network", create=False)
            _patch_network_table(step, "verifier", "public", create=False)
    TaskConfig.model_validate(data)
    patched = toml.dumps(data)
    TaskConfig.model_validate(tomllib.loads(patched))
    return patched


def _matches_task_filters(
    dir_name: str,
    task_name: str | None,
    include_patterns: Sequence[str] | None,
    exclude_patterns: Sequence[str] | None,
) -> bool:
    candidates = [dir_name] + ([task_name] if task_name else [])
    if include_patterns:
        if not any(fnmatch.fnmatch(cand, pat) for cand in candidates for pat in include_patterns):
            return False
    if exclude_patterns:
        if any(fnmatch.fnmatch(cand, pat) for cand in candidates for pat in exclude_patterns):
            return False
    return True


def stage_agent_offline_tasks(
    source_path: Path,
    staging_root: Path,
    *,
    include_patterns: Sequence[str] | None = None,
    exclude_patterns: Sequence[str] | None = None,
) -> Path:
    """Copy selected local task(s) into a temp dir with `[agent] network_mode = "no-network"`."""
    src = source_path.resolve()
    if not src.is_dir():
        raise FileNotFoundError(f"task/dataset path does not exist: {src}")

    def _copy_and_patch(task_src: Path, task_dst: Path) -> None:
        shutil.copytree(task_src, task_dst, symlinks=True)
        toml_path = task_dst / "task.toml"
        patched = patch_task_toml_agent_offline(toml_path.read_text(encoding="utf-8"))
        toml_path.write_text(patched, encoding="utf-8")

    if (src / "task.toml").is_file():
        dst = staging_root / src.name
        _copy_and_patch(src, dst)
        return dst

    dst_dataset = staging_root / src.name
    dst_dataset.mkdir(parents=True, exist_ok=True)
    staged = 0
    for child in sorted(src.iterdir()):
        toml_file = child / "task.toml"
        if not child.is_dir() or not toml_file.is_file():
            continue
        parsed = tomllib.loads(toml_file.read_text(encoding="utf-8"))
        task_name = parsed.get("task", {}).get("name") if isinstance(parsed.get("task"), dict) else None
        if not _matches_task_filters(child.name, task_name, include_patterns, exclude_patterns):
            continue
        _copy_and_patch(child, dst_dataset / child.name)
        staged += 1
    if staged == 0:
        raise ValueError(f"no tasks in {src} matched the requested filters")
    return dst_dataset


def build_harbor_command(
    args: argparse.Namespace,
    *,
    harbor_bin: str,
    socket_dir: Path,
    token_file: Path,
    path_override: Path | None = None,
) -> list[str]:
    """Construct the `harbor run` argument list for a bridge-backed AsheAgent job."""
    cmd = [
        harbor_bin,
        "run",
        "--agent",
        "ashe_agent_harbor:AsheAgent",
        "-m",
        args.model,
        "--mounts",
        json.dumps([{"type": "bind", "source": str(socket_dir), "target": _CONTAINER_SOCKET_DIR}]),
        "--ak",
        f"llm_socket={_CONTAINER_SOCKET_PATH}",
        "--ak",
        f"llm_token_file={token_file}",
        "--n-concurrent",
        str(args.n_concurrent),
        "-k",
        str(args.n_samples),
    ]
    if path_override is not None:
        cmd.extend(["-p", str(path_override)])
    elif args.path:
        cmd.extend(["-p", str(Path(args.path).expanduser())])
    if args.dataset:
        cmd.extend(["-d", args.dataset])
    for pattern in args.include_task_name or []:
        cmd.extend(["-i", pattern])
    for pattern in args.exclude_task_name or []:
        cmd.extend(["-x", pattern])
    if args.n_tasks is not None:
        cmd.extend(["-l", str(args.n_tasks)])
    if args.jobs_dir:
        cmd.extend(["-o", str(Path(args.jobs_dir).expanduser())])
    if args.job_name:
        cmd.extend(["--job-name", args.job_name])
    if args.offline:
        cmd.extend(["--extra-docker-compose", str(_NO_NETWORK_COMPOSE)])
    if args.bin_dir:
        cmd.extend(["--ak", f"bin_dir={Path(args.bin_dir).expanduser()}"])
    if args.context_limit is not None:
        cmd.extend(["--ak", f"context_limit={args.context_limit}"])
    if args.max_window is not None:
        cmd.extend(["--ak", f"max_checkpoint_window_size={args.max_window}"])
    if args.effort:
        cmd.extend(["--effort", args.effort])
    if args.efforts:
        cmd.extend(["--ak", f"reasoning_efforts={args.efforts}"])
    if args.temperature is not None:
        cmd.extend(["--ak", f"temperature={args.temperature}"])
    if args.timeout_sec is not None:
        cmd.extend(["--ak", f"timeout_sec={args.timeout_sec}"])
    if args.max_retries is not None:
        cmd.extend(["--ak", f"max_retries={args.max_retries}"])
    if args.timeout_multiplier is not None:
        cmd.extend(["--timeout-multiplier", str(args.timeout_multiplier)])
    if args.force_build:
        cmd.append("--force-build")
    if args.no_delete:
        cmd.append("--no-delete")
    if args.quiet:
        cmd.append("--quiet")
    if getattr(args, "bridge", None):
        cmd.extend(["--bridge", args.bridge])
    if getattr(args, "bridge_prompt_path", None):
        cmd.extend(["--bridge-prompt-path", str(Path(args.bridge_prompt_path).expanduser())])
    for raw_bk in getattr(args, "bridge_kwargs", None) or []:
        cmd.extend(["--bk", raw_bk])
    user_agent = getattr(args, "user_agent", None)
    if user_agent:
        cmd.extend(["--user-agent", user_agent])
        user_model = getattr(args, "user_model", None) or args.model
        cmd.extend(["--user-model", user_model])
        if getattr(args, "user_persona_path", None):
            cmd.extend(["--user-persona-path", str(Path(args.user_persona_path).expanduser())])
        explicit_uk = list(getattr(args, "user_agent_kwargs", None) or [])
        explicit_uk_keys = {item.split("=", 1)[0] for item in explicit_uk if "=" in item}
        if user_agent == "ashe_agent_harbor:AsheAgent":
            defaults: list[tuple[str, str]] = [
                ("llm_socket", _CONTAINER_SOCKET_PATH),
                ("llm_token_file", str(token_file)),
            ]
            if args.bin_dir:
                defaults.append(("bin_dir", str(Path(args.bin_dir).expanduser())))
            if args.context_limit is not None:
                defaults.append(("context_limit", str(args.context_limit)))
            if args.max_window is not None:
                defaults.append(("max_checkpoint_window_size", str(args.max_window)))
            if args.efforts:
                defaults.append(("reasoning_efforts", args.efforts))
            for k, v in defaults:
                if k not in explicit_uk_keys:
                    cmd.extend(["--uk", f"{k}={v}"])
        for raw_uk in explicit_uk:
            cmd.extend(["--uk", raw_uk])
    for raw_ak in args.extra_ak or []:
        cmd.extend(["--ak", raw_ak])
    return cmd


def _clean_harbor_env() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if k not in _STRIPPED_ENV_KEYS}


def _print_scorecard(job_dir: Path) -> None:
    bun_bin = shutil.which("bun")
    if not bun_bin or not _EVAL_CLI_PATH.is_file() or not job_dir.is_dir():
        return
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", tempfile.gettempdir()),
        "TMPDIR": os.environ.get("TMPDIR", tempfile.gettempdir()),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
        "TZ": os.environ.get("TZ", "UTC"),
    }
    proc = subprocess.run(
        [bun_bin, str(_EVAL_CLI_PATH), "scorecard", "--job", str(job_dir)],
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        print("\n" + proc.stdout.strip(), flush=True)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="ashe-harbor-run",
        description="Run Harbor trials with AsheAgent over an automatically managed UnixLlmBridge.",
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("-p", "--path", help="Path to a local Harbor task or dataset directory.")
    source.add_argument("-d", "--dataset", help="Registry dataset name@version.")
    parser.add_argument("-i", "--include-task-name", action="append", help="Include task name/glob (repeatable).")
    parser.add_argument("-x", "--exclude-task-name", action="append", help="Exclude task name/glob (repeatable).")
    parser.add_argument("-l", "--n-tasks", type=int, help="Maximum number of tasks to run.")
    parser.add_argument("-m", "--model", required=True, help="Harbor model slug (e.g. openai/<upstream-model>).")
    parser.add_argument("--upstream", required=True, help="Upstream OpenAI Responses base URL.")
    parser.add_argument("--api-key-file", required=True, help="Host 0600 file holding the upstream API key.")
    parser.add_argument("-o", "--jobs-dir", default="jobs", help="Directory to store Harbor job outputs.")
    parser.add_argument("--job-name", help="Explicit Harbor job directory name.")
    parser.add_argument("-n", "--n-concurrent", type=int, default=1, help="Concurrent trials (default 1).")
    parser.add_argument("-k", "--n-samples", type=int, default=1, help="Samples per task (default 1).")
    net_group = parser.add_mutually_exclusive_group()
    net_group.add_argument("--offline", action="store_true", help="Apply no-network.yaml (network_mode: none for agent and verifier).")
    net_group.add_argument(
        "--agent-offline",
        action="store_true",
        help="Stage local task(s) with [agent] network_mode='no-network' and [verifier] network_mode='public'.",
    )
    parser.add_argument("--bin-dir", help="Host directory holding compiled `ashe-agent` and `aa` binaries.")
    parser.add_argument("--context-limit", type=int, help="Model context window limit in config.json.")
    parser.add_argument("--max-window", type=int, help="maxCheckpointWindowSize in config.json and aa exec.")
    parser.add_argument("--effort", help="Main-turn reasoning effort.")
    parser.add_argument("--efforts", help="Comma-separated supported reasoning efforts (e.g. low,high,max).")
    parser.add_argument("--temperature", type=float, help="Optional sampling temperature.")
    parser.add_argument("--timeout-sec", type=int, help="Wall-clock timeout passed to aa exec --timeout.")
    parser.add_argument("--max-retries", type=int, help="Automatic retries passed to aa exec --max-retries.")
    parser.add_argument("--upstream-timeout-sec", type=int, default=DEFAULT_UPSTREAM_TIMEOUT_SEC, help="Bridge upstream timeout.")
    parser.add_argument("--timeout-multiplier", type=float, help="Harbor task timeout multiplier.")
    parser.add_argument("--force-build", action="store_true", help="Force rebuild of task Docker images.")
    parser.add_argument("--no-delete", action="store_true", help="Keep Docker containers after completion.")
    parser.add_argument("-q", "--quiet", action="store_true", help="Suppress per-trial progress display.")
    parser.add_argument("--bridge", choices=["acp"], help="Protocol bridge for simulated-user trials (e.g. acp).")
    parser.add_argument("--bridge-prompt-path", help="Plain-text bridge prompt override for simulated-user trials.")
    parser.add_argument("--bk", dest="bridge_kwargs", action="append", help="Bridge kwarg key=value (repeatable).")
    parser.add_argument("--user-agent", help="Simulated user agent for multi-turn trials (e.g. ashe_agent_harbor:AsheAgent).")
    parser.add_argument("--user-model", help="Model name for the simulated user agent (defaults to --model).")
    parser.add_argument("--user-persona-path", help="Persona file injected into {{ persona }} for the simulated user.")
    parser.add_argument("--uk", dest="user_agent_kwargs", action="append", help="User-agent kwarg key=value (repeatable).")
    parser.add_argument("--ak", dest="extra_ak", action="append", help="Additional key=value agent kwarg (repeatable).")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    if args.agent_offline and not args.path:
        print("ashe-harbor-run: --agent-offline requires a local -p/--path task or dataset directory", file=sys.stderr)
        return 2
    try:
        api_key = read_owner_only_secret(Path(args.api_key_file).expanduser(), label="--api-key-file")
        harbor_bin = _resolve_harbor_bin()
    except (BridgeError, FileNotFoundError, OSError) as exc:
        print(f"ashe-harbor-run: {exc}", file=sys.stderr)
        return 1

    jobs_root = Path(args.jobs_dir).expanduser()
    before_jobs = {p.name for p in jobs_root.iterdir()} if jobs_root.is_dir() else set()

    with tempfile.TemporaryDirectory(prefix="ashe-harbor-run-") as tmp_root:
        root = Path(tmp_root)
        sock_dir = root / "llm"
        sock_dir.mkdir(mode=0o755)
        os.chmod(sock_dir, 0o755)
        sock_path = sock_dir / "llm.sock"
        token_file = root / "bridge.token"

        try:
            staged_path: Path | None = None
            if args.agent_offline:
                staged_path = stage_agent_offline_tasks(
                    Path(args.path).expanduser(),
                    root / "tasks",
                    include_patterns=args.include_task_name,
                    exclude_patterns=args.exclude_task_name,
                )
            bridge = UnixLlmBridge(
                socket_path=sock_path,
                upstream_url=args.upstream,
                upstream_api_key=api_key,
                upstream_timeout_sec=args.upstream_timeout_sec,
            )
            with bridge:
                write_owner_only_secret(token_file, bridge.client_token)
                cmd = build_harbor_command(
                    args,
                    harbor_bin=harbor_bin,
                    socket_dir=sock_dir,
                    token_file=token_file,
                    path_override=staged_path,
                )
                proc = subprocess.run(cmd, env=_clean_harbor_env(), check=False)
        except (BridgeError, ValueError, FileNotFoundError, OSError) as exc:
            print(f"ashe-harbor-run: {exc}", file=sys.stderr)
            return 1

    if args.job_name:
        _print_scorecard(jobs_root / args.job_name)
    elif jobs_root.is_dir():
        created = sorted(
            (p for p in jobs_root.iterdir() if p.is_dir() and p.name not in before_jobs),
            key=lambda p: p.stat().st_mtime,
        )
        if created:
            _print_scorecard(created[-1])
    return proc.returncode


if __name__ == "__main__":
    raise SystemExit(main())
