"""Thin Harbor `BaseInstalledAgent` adapter delegating schema, ATIF, and scorecard logic to `@ashe-agent/eval`."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import uuid
from dataclasses import replace
from pathlib import Path, PurePosixPath
from typing import Any, override

from pydantic import Field, field_validator

from harbor.agents.agent_auth_resolution import (
    MissingModelCredentialError,
    ModelConnectionSpec,
    ProviderAccess,
    ResolvedModelConnection,
)
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import (
    BaseInstalledAgent,
    with_prompt_template,
)
from harbor.agents.options import InstalledAgentOptions
from harbor.agents.protocols import ACPAgentMixin
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext, ModelUsage
from harbor.models.bridge import BridgeKind
from harbor.models.model_api_format import ModelApiFormat
from harbor.models.trajectories import Trajectory
from harbor.utils.env import embedded_env_var_templates
from harbor.utils.trajectory_utils import format_trajectory_json

from .bridge import (
    CONTAINER_PERL_RELAY_SCRIPT,
    CONTAINER_RELAY_SCRIPT,
    PLACEHOLDER_BASE_URL,
    BridgeError,
    read_owner_only_secret,
)

_EVAL_CLI_PATH = Path(__file__).resolve().parents[2] / "src" / "cli.ts"
_DEFAULT_PROVIDER_ID = "harbor"
_DEFAULT_CONTEXT_LIMIT = 400_000
_REMOTE_BIN_DIR = PurePosixPath("/installed-agent/bin")
_REMOTE_HOME = PurePosixPath("/installed-agent/ashe-agent-home")
_OUT_SUBDIR = "ashe-agent"
_EXEC_LOG_NAME = "aa-exec.log"


def _default_bin_dir() -> Path:
    return Path.home() / ".local" / "share" / "ashe-agent" / "current" / "bin"


def _resolve_bin_dir(raw: str | None) -> Path:
    return Path(raw).expanduser() if raw else _default_bin_dir()


def _resolve_bun(explicit: str | None) -> str:
    candidate = explicit or shutil.which("bun")
    if not candidate or not Path(candidate).is_file():
        raise ValueError("Bun runtime not found on PATH; install Bun or pass --ak bun_bin=<path>.")
    return candidate


def _validate_host_binaries(bin_dir: Path) -> tuple[Path, Path]:
    server_bin = bin_dir / "ashe-agent"
    cli_bin = bin_dir / "aa"
    for path in (server_bin, cli_bin):
        if not path.is_file():
            raise ValueError(
                f"AsheAgent binary not found at {path}. Build or install ashe-agent or pass --ak bin_dir=<dir>."
            )
    return server_bin, cli_bin


def _normalize_effort(raw: str | None) -> str | None:
    if raw is None:
        return None
    stripped = raw.strip()
    return stripped or None


def _run_eval_cli(
    args: list[str],
    *,
    bun_bin: str,
    stdin_text: str | None = None,
    expect_json: bool = True,
) -> dict[str, Any]:
    if not _EVAL_CLI_PATH.is_file():
        raise RuntimeError(f"@ashe-agent/eval CLI not found at {_EVAL_CLI_PATH}")
    bun_dir = str(Path(bun_bin).resolve().parent)
    safe_env = {
        "PATH": f"{bun_dir}:/usr/local/bin:/usr/bin:/bin",
        "HOME": str(Path.home()),
        "TMPDIR": tempfile.gettempdir(),
        "LANG": "C.UTF-8",
        "TZ": "UTC",
    }
    proc = subprocess.run(
        [bun_bin, str(_EVAL_CLI_PATH), *args],
        input=stdin_text,
        text=True,
        capture_output=True,
        env=safe_env,
        check=False,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise ValueError(f"@ashe-agent/eval {args[0]} failed (exit {proc.returncode}): {detail}")
    return json.loads(proc.stdout) if expect_json else {}


class AsheAgentOptions(InstalledAgentOptions):
    """User-facing Harbor agent kwargs (`--ak key=value`)."""

    bin_dir: str | None = Field(
        default=None,
        description="Host directory holding compiled `ashe-agent` and `aa` binaries.",
    )
    bun_bin: str | None = Field(
        default=None,
        description="Optional host path to the Bun executable used for `@ashe-agent/eval` CLI helpers.",
    )
    context_limit: int = Field(
        default=_DEFAULT_CONTEXT_LIMIT,
        ge=1,
        description="Model context window limit configured in AsheAgent's config.json.",
    )
    max_checkpoint_window_size: int | None = Field(
        default=None,
        ge=1,
        description="Maximum checkpoint window size passed to `config.json` and `aa exec --max-window`.",
    )
    reasoning_efforts: list[str] | None = Field(
        default=None,
        description="Optional list (or comma-separated string) of supported reasoning efforts for model capabilities.",
    )
    temperature: float | None = Field(
        default=None,
        ge=0.0,
        le=2.0,
        description="Optional sampling temperature.",
    )

    @field_validator("reasoning_efforts", mode="before")
    @classmethod
    def _coerce_reasoning_efforts(cls, value: Any) -> list[str] | None:
        if value is None:
            return None
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped:
                return None
            if stripped.startswith("["):
                parsed = json.loads(stripped)
                if not isinstance(parsed, list):
                    raise ValueError("reasoning_efforts must be a list or comma-separated string")
                return [str(item).strip() for item in parsed if str(item).strip()]
            return [part.strip() for part in stripped.split(",") if part.strip()]
        if isinstance(value, (list, tuple)):
            return [str(item).strip() for item in value if str(item).strip()]
        raise ValueError("reasoning_efforts must be a list or comma-separated string")
    auxiliary_models: dict[str, str] | None = Field(
        default=None,
        description="Optional map of auxiliary task (`handoff`, `compaction`, `research`, `title`) to model id.",
    )
    llm_socket: str | None = Field(
        default=None,
        description="Container path to a mounted host Unix-socket LLM bridge (e.g. /run/ashe-llm/llm.sock).",
    )
    llm_token_file: str | None = Field(
        default=None,
        description="Host path to an owner-only (0600) file holding the bridge bearer token (required with llm_socket).",
    )
    timeout_sec: int = Field(
        default=7200,
        ge=1,
        description="Maximum wall-clock seconds passed to `aa exec --timeout` and `aa acp --timeout`.",
    )
    max_retries: int = Field(
        default=4,
        ge=0,
        description="Maximum automatic retries passed to `aa exec --max-retries` and `aa acp --max-retries`.",
    )
    user_time_zone: str = Field(
        default="UTC",
        description="IANA time zone configured in AsheAgent's config.json.",
    )


class AsheAgent(BaseInstalledAgent, ACPAgentMixin):
    """Runs AsheAgent inside a Harbor task environment via compiled `aa exec --local` or `aa acp --local`."""

    capabilities = AgentCapabilities(
        base_url=True,
        reasoning_effort=True,
        atif=True,
        resume=True,
        skills=True,
        mcp_servers=True,
        mcp_http_headers=True,
        bridges=frozenset({BridgeKind.ACP}),
    )
    MODEL_CONNECTION = ModelConnectionSpec(
        default_provider="openai",
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["OPENAI_API_KEY", "ASHE_AGENT_EVAL_API_KEY"],
            base_url_candidate_names=["OPENAI_BASE_URL", "OPENAI_API_BASE"],
        ),
        api_key_destination_names={"default": "OPENAI_API_KEY"},
        base_url_destination_names={"default": "OPENAI_BASE_URL"},
        supported_api_formats=[ModelApiFormat.OPENAI_RESPONSES],
        default_api_format_by_provider={"default": ModelApiFormat.OPENAI_RESPONSES},
    )

    options_model = AsheAgentOptions
    options: AsheAgentOptions

    @staticmethod
    @override
    def name() -> str:
        return "ashe-agent"

    @property
    @override
    def extra_env(self) -> dict[str, str]:
        """Never inject provider API keys or base URLs into container process environments."""
        base = super().extra_env
        conn = self.model_connection
        strip = {
            "OPENAI_API_KEY",
            "ASHE_AGENT_EVAL_API_KEY",
            "OPENAI_BASE_URL",
            "OPENAI_API_BASE",
            *conn.api_key_candidate_names,
            *conn.base_url_candidate_names,
            *conn.base_url_destination_names,
        }
        for key in (
            self._model_api_key_name,
            conn.api_key_source_name,
            conn.api_key_destination_name,
            conn.base_url_source_name,
        ):
            if key:
                strip.add(key)
        for srv in self.mcp_servers:
            for header_val in (srv.headers or {}).values():
                for var_name, _default in embedded_env_var_templates(header_val):
                    strip.add(var_name)
        return {k: v for k, v in base.items() if k not in strip}

    @override
    def extra_env_for_bridge(self, bridge: BridgeKind) -> dict[str, str]:
        """Apply the same credential, base-URL, and MCP header stripping for bridge trials."""
        return self.extra_env

    @classmethod
    @override
    def preflight(
        cls,
        kwargs: dict[str, Any] | None = None,
        env=None,
    ) -> None:
        super().preflight(kwargs, env)
        options = cls.parse_options(kwargs, env)
        assert isinstance(options, AsheAgentOptions)
        _resolve_bun(options.bun_bin)
        if not options.skip_install:
            _validate_host_binaries(_resolve_bin_dir(options.bin_dir))
        if options.llm_socket is not None:
            if not options.llm_socket.startswith("/") or any(ch.isspace() for ch in options.llm_socket):
                raise ValueError("llm_socket must be an absolute container path without whitespace")
            if options.base_url is not None:
                raise ValueError("llm_socket cannot be combined with --base-url")
            if not options.llm_token_file:
                raise ValueError("llm_socket requires --ak llm_token_file=<0600-path>")
        if options.llm_token_file is not None:
            if options.llm_socket is None:
                raise ValueError("llm_token_file requires llm_socket")
            try:
                read_owner_only_secret(Path(options.llm_token_file).expanduser(), label="llm_token_file")
            except BridgeError as exc:
                raise ValueError(str(exc)) from None
        if (
            options.max_checkpoint_window_size is not None
            and options.max_checkpoint_window_size > options.context_limit
        ):
            raise ValueError(
                f"max_checkpoint_window_size ({options.max_checkpoint_window_size}) "
                f"exceeds context_limit ({options.context_limit})"
            )

    @classmethod
    @override
    def resolve_model_connection_config(
        cls,
        model_name,
        resolve_env,
        *,
        skip_model_parsing=False,
        explicit_env=None,
        base_url=None,
        model_api_key_name=None,
        model_api_format=None,
        kwargs=None,
        spec=None,
        model_api_key_from_kwargs=None,
        base_url_from_kwargs=None,
    ) -> ResolvedModelConnection:
        access = super().resolve_model_connection_config(
            model_name,
            resolve_env,
            skip_model_parsing=skip_model_parsing,
            explicit_env=explicit_env,
            base_url=base_url,
            model_api_key_name=model_api_key_name,
            model_api_format=model_api_format,
            kwargs=kwargs,
            spec=spec,
            model_api_key_from_kwargs=model_api_key_from_kwargs,
            base_url_from_kwargs=base_url_from_kwargs,
        )
        if (kwargs or {}).get("llm_socket") and (base_url or base_url_from_kwargs):
            raise ValueError("llm_socket cannot be combined with --base-url")

        strip_keys = {
            "OPENAI_API_KEY",
            "ASHE_AGENT_EVAL_API_KEY",
            "OPENAI_BASE_URL",
            "OPENAI_API_BASE",
            *access.api_key_candidate_names,
            *access.base_url_candidate_names,
            *access.base_url_destination_names,
        }
        for key in (
            model_api_key_name,
            access.api_key_source_name,
            access.api_key_destination_name,
            access.base_url_source_name,
        ):
            if key:
                strip_keys.add(key)
        cleaned_env = {k: v for k, v in access.env.items() if k not in strip_keys}

        if (kwargs or {}).get("llm_socket"):
            return replace(
                access,
                api_key=None,
                api_key_source_name=None,
                api_key_destination_name=None,
                candidate_base_url=None,
                user_supplied_base_url=None,
                base_url_source_name=None,
                base_url_destination_names=[],
                resolved_base_url=None,
                inferred_base_url=None,
                can_configure_base_url=False,
                env=cleaned_env,
            )
        return replace(
            access,
            env=cleaned_env,
            api_key_destination_name=None,
            base_url_destination_names=[],
        )

    @classmethod
    @override
    def check_model_credentials(
        cls,
        connection: ResolvedModelConnection,
        *,
        kwargs: dict[str, Any],
        env,
        explicit_env=None,
    ) -> None:
        if kwargs.get("llm_socket"):
            if not kwargs.get("llm_token_file"):
                raise MissingModelCredentialError(
                    "AsheAgent with llm_socket requires --ak llm_token_file=<0600-path>."
                )
            return
        if not connection.api_key:
            raise MissingModelCredentialError(
                "AsheAgent requires a model API key (e.g. OPENAI_API_KEY or --api-key-name) "
                "or --ak llm_socket=<sock> --ak llm_token_file=<file>."
            )

    @override
    def get_version_command(self) -> str | None:
        return f"{shlex.quote((_REMOTE_BIN_DIR / 'aa').as_posix())} --version"

    @override
    def parse_version(self, stdout: str) -> str:
        text = stdout.strip()
        for line in text.splitlines():
            parts = line.strip().split()
            if len(parts) == 2 and parts[0] == "aa":
                return parts[1]
        return text

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        server_bin, cli_bin = _validate_host_binaries(_resolve_bin_dir(self.options.bin_dir))
        await self.exec_as_root(
            environment,
            command=f"mkdir -p {shlex.quote(_REMOTE_BIN_DIR.as_posix())}",
        )
        remote_server = (_REMOTE_BIN_DIR / "ashe-agent").as_posix()
        remote_cli = (_REMOTE_BIN_DIR / "aa").as_posix()
        await environment.upload_file(server_bin, remote_server)
        await environment.upload_file(cli_bin, remote_cli)
        await self.exec_as_root(
            environment,
            command=(
                f"chmod 755 {shlex.quote(remote_server)} {shlex.quote(remote_cli)} && "
                f"ln -sf {shlex.quote(remote_server)} /usr/local/bin/ashe-agent && "
                f"ln -sf {shlex.quote(remote_cli)} /usr/local/bin/aa && "
                f"{shlex.quote(remote_cli)} --version"
            ),
        )

    async def _agent_env_info(self, environment: BaseEnvironment) -> tuple[str, str, str | None]:
        result = await self.exec_as_agent(
            environment,
            command='printf "\\nASHE_AGENT_ID %s %s\\nASHE_AGENT_CWD %s\\n" "$(id -u)" "$(id -g)" "$(pwd)"',
        )
        stdout = result.stdout or ""
        match = re.search(r"^ASHE_AGENT_ID ([0-9]+) ([0-9]+)$", stdout, re.MULTILINE)
        if match is None:
            raise RuntimeError("Could not resolve agent uid/gid inside environment")
        cwd_match = re.search(r"^ASHE_AGENT_CWD (/.*)$", stdout, re.MULTILINE)
        workdir = cwd_match.group(1).strip() if cwd_match is not None else None
        return match.group(1), match.group(2), workdir

    async def _upload_private_text(
        self,
        environment: BaseEnvironment,
        *,
        content: str,
        remote_path: str,
        filename: str,
        uid: str,
        gid: str,
        mode: str = "600",
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-") as tmp_dir:
            local_path = Path(tmp_dir) / filename
            fd = os.open(local_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
                stream.write(content)
            await environment.upload_file(local_path, remote_path)
        quoted = shlex.quote(remote_path)
        await self.exec_as_root(
            environment,
            command=f"chown {uid}:{gid} {quoted} && chmod {mode} {quoted}",
        )

    def _resolved_upstream_model(self) -> str:
        if not self.model_name:
            raise ValueError("AsheAgent requires a model name (-m <provider>/<model>)")
        _, model = self._parse_model_name(self.model_name)
        return model

    def _resolved_api_key_bytes(self) -> str:
        if self.options.llm_socket:
            if not self.options.llm_token_file:
                raise ValueError("AsheAgent with llm_socket requires --ak llm_token_file=<0600-path>")
            return read_owner_only_secret(
                Path(self.options.llm_token_file).expanduser(),
                label="llm_token_file",
            )
        api_key = self.model_connection.api_key
        if not api_key:
            raise ValueError("AsheAgent requires a model API key or llm_socket + llm_token_file")
        return api_key

    def _resolved_mcp_headers(self) -> dict[str, dict[str, str]]:
        if not self.mcp_servers:
            return {}
        header_env = self.mcp_header_env
        resolved: dict[str, dict[str, str]] = {}
        for server_name, header_refs in header_env.refs.items():
            resolved[server_name] = {
                header_name: header_env.env[var_name]
                for header_name, var_name in header_refs.items()
            }
        return resolved

    def _serialized_mcp_servers(self) -> list[dict[str, Any]]:
        return [
            {
                "name": srv.name,
                "transport": srv.transport,
                "command": srv.command,
                "args": list(srv.args),
                "url": srv.url,
            }
            for srv in self.mcp_servers
        ]

    def _remote_home(self) -> PurePosixPath:
        """Role-scoped home directory so target and simulated-user AsheAgent instances never collide."""
        role = getattr(self, "environment_logs_dir", PurePosixPath("/logs/agent")).name
        if not role or role == "agent":
            return _REMOTE_HOME
        safe_role = re.sub(r"[^A-Za-z0-9._-]+", "-", role).strip("-") or "role"
        return PurePosixPath(f"{_REMOTE_HOME.as_posix()}-{safe_role}")

    def _remote_paths(self) -> dict[str, PurePosixPath]:
        home = self._remote_home()
        return {
            "home": home,
            "secrets": home / "secrets",
            "api_key": home / "api-key",
            "agents_md": home / "AGENTS.md",
            "config": home / "config.json",
            "config_template": home / "config.template.json",
            "relay_py": home / "relay.py",
            "relay_pl": home / "relay.pl",
            "relay_port": home / "relay.port",
            "relay_pid": home / "relay.pid",
            "relay_log": home / "relay.log",
            "aa_pid": home / "aa.pid",
            "instruction": home / "instruction.txt",
            "last_session_id": home / "last-session-id",
        }

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        bun_bin = _resolve_bun(self.options.bun_bin)
        uid, gid, workdir = await self._agent_env_info(environment)
        paths = self._remote_paths()
        home_q = shlex.quote(paths["home"].as_posix())
        secrets_q = shlex.quote(paths["secrets"].as_posix())
        await self.exec_as_root(
            environment,
            command=(
                f"mkdir -p {home_q} {secrets_q} && "
                f"chown -R {uid}:{gid} {home_q} && "
                f"chmod 700 {home_q} {secrets_q}"
            ),
        )

        if workdir:
            instructions = (
                f"The task workspace directory is `{workdir}`. Resolve relative paths from the prompt against "
                f"`{workdir}` (pass `workdir: \"{workdir}\"` to shell commands or use absolute paths under `{workdir}`). "
                "Your session directory is separate and holds your `research/`, `timelines/`, `memory/`, and `scratch/` directories.\n"
            )
            await self._upload_private_text(
                environment,
                content=instructions,
                remote_path=paths["agents_md"].as_posix(),
                filename="AGENTS.md",
                uid=uid,
                gid=gid,
                mode="600",
            )

        api_key = self._resolved_api_key_bytes()
        await self._upload_private_text(
            environment,
            content=api_key,
            remote_path=paths["api_key"].as_posix(),
            filename="api-key",
            uid=uid,
            gid=gid,
            mode="600",
        )

        upstream_model = self._resolved_upstream_model()
        base_url = (
            PLACEHOLDER_BASE_URL
            if self.options.llm_socket
            else (self.model_connection.execution_base_url or "https://api.openai.com/v1")
        )
        request_payload = {
            "baseUrl": base_url,
            "apiKeyFile": paths["api_key"].as_posix(),
            "upstreamModel": upstream_model,
            "providerId": _DEFAULT_PROVIDER_ID,
            "contextLimit": self.options.context_limit,
            "maxCheckpointWindowSize": self.options.max_checkpoint_window_size,
            "reasoningEffort": _normalize_effort(self.options.reasoning_effort),
            "reasoningEfforts": self.options.reasoning_efforts,
            "temperature": self.options.temperature,
            "auxiliaryModels": self.options.auxiliary_models,
            "skillsDir": self.skills_dir,
            "mcpServers": self._serialized_mcp_servers(),
            "mcpHeaders": self._resolved_mcp_headers(),
            "secretsDir": paths["secrets"].as_posix(),
            "userTimeZone": self.options.user_time_zone,
        }
        rendered = _run_eval_cli(
            ["render-config"],
            bun_bin=bun_bin,
            stdin_text=json.dumps(request_payload),
        )

        for remote_header_path, header_content in rendered.get("mcpHeaderFiles", {}).items():
            await self._upload_private_text(
                environment,
                content=header_content,
                remote_path=remote_header_path,
                filename=PurePosixPath(remote_header_path).name,
                uid=uid,
                gid=gid,
                mode="600",
            )

        config_json = json.dumps(rendered["config"], indent=2) + "\n"
        if self.options.llm_socket:
            await self._upload_private_text(
                environment,
                content=config_json,
                remote_path=paths["config_template"].as_posix(),
                filename="config.template.json",
                uid=uid,
                gid=gid,
                mode="600",
            )
            await self._upload_private_text(
                environment,
                content=CONTAINER_RELAY_SCRIPT,
                remote_path=paths["relay_py"].as_posix(),
                filename="relay.py",
                uid=uid,
                gid=gid,
                mode="700",
            )
            await self._upload_private_text(
                environment,
                content=CONTAINER_PERL_RELAY_SCRIPT,
                remote_path=paths["relay_pl"].as_posix(),
                filename="relay.pl",
                uid=uid,
                gid=gid,
                mode="700",
            )
        else:
            await self._upload_private_text(
                environment,
                content=config_json,
                remote_path=paths["config"].as_posix(),
                filename="config.json",
                uid=uid,
                gid=gid,
                mode="600",
            )

    @override
    def acp_command(self) -> list[str]:
        paths = self._remote_paths()
        out_dir = self.environment_logs_dir / _OUT_SUBDIR
        cmd = [
            (_REMOTE_BIN_DIR / "aa").as_posix(),
            "--home",
            paths["home"].as_posix(),
            "acp",
            "--local",
            "--auto-approve",
            "always",
            "--on-question",
            "surface",
            "--timeout",
            str(self.options.timeout_sec),
            "--max-retries",
            str(self.options.max_retries),
            "--out",
            out_dir.as_posix(),
        ]
        if self.options.max_checkpoint_window_size is not None:
            cmd.extend(["--max-window", str(self.options.max_checkpoint_window_size)])
        effort = _normalize_effort(self.options.reasoning_effort)
        if effort is not None:
            cmd.extend(["--effort", effort])
        if self.options.temperature is not None:
            cmd.extend(["--temperature", str(self.options.temperature)])
        return cmd

    @override
    def acp_env(self) -> dict[str, str]:
        return {}

    @override
    async def acp_install(self, environment: BaseEnvironment) -> None:
        paths = self._remote_paths()
        out_dir = self.environment_logs_dir / _OUT_SUBDIR
        await self.exec_as_agent(environment, command=f"mkdir -p {shlex.quote(out_dir.as_posix())}")
        if not self.options.llm_socket:
            return
        sock_q = shlex.quote(self.options.llm_socket)
        relay_py_q = shlex.quote(paths["relay_py"].as_posix())
        relay_pl_q = shlex.quote(paths["relay_pl"].as_posix())
        port_file_q = shlex.quote(paths["relay_port"].as_posix())
        pid_file_q = shlex.quote(paths["relay_pid"].as_posix())
        relay_log_q = shlex.quote(paths["relay_log"].as_posix())
        tpl_q = shlex.quote(paths["config_template"].as_posix())
        cfg_q = shlex.quote(paths["config"].as_posix())
        provider_q = shlex.quote(_DEFAULT_PROVIDER_ID)
        placeholder_q = shlex.quote(PLACEHOLDER_BASE_URL)
        start_cmd = "\n".join([
            f"if [ -s {pid_file_q} ]; then kill \"$(cat {pid_file_q})\" 2>/dev/null || true; fi",
            f"rm -f {port_file_q} {pid_file_q} {relay_log_q} {cfg_q}",
            "if command -v python3 >/dev/null 2>&1; then",
            f"  nohup python3 {relay_py_q} {sock_q} {port_file_q} {tpl_q} {cfg_q} {provider_q} </dev/null > {relay_log_q} 2>&1 &",
            "elif command -v perl >/dev/null 2>&1; then",
            f"  nohup perl {relay_pl_q} {sock_q} {port_file_q} {tpl_q} {cfg_q} {placeholder_q} </dev/null > {relay_log_q} 2>&1 &",
            "else",
            '  echo "llm_socket requires python3 or perl inside the task container" >&2',
            "  exit 1",
            "fi",
            f"relay_pid=$!; printf '%s\\n' \"$relay_pid\" > {pid_file_q}",
            f'i=0; while [ ! -s {port_file_q} ] && [ $i -lt 100 ] && kill -0 "$relay_pid" 2>/dev/null; do sleep 0.05; i=$((i+1)); done',
            f'[ -s {port_file_q} ] || {{ echo "ACP relay failed to start" >&2; [ -f {relay_log_q} ] && head -c 4096 {relay_log_q} >&2; exit 1; }}',
        ])
        await self.exec_as_agent(environment, command=start_cmd)

    @override
    async def acp_teardown(self, environment: BaseEnvironment) -> None:
        paths = self._remote_paths()
        pid_file_q = shlex.quote(paths["relay_pid"].as_posix())
        await self.exec_as_agent(
            environment,
            command=f"if [ -s {pid_file_q} ]; then kill \"$(cat {pid_file_q})\" 2>/dev/null || true; rm -f {pid_file_q}; fi",
        )

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        paths = self._remote_paths()
        out_dir = self.environment_logs_dir / _OUT_SUBDIR
        exec_log = self.environment_logs_dir / _EXEC_LOG_NAME
        resuming = bool(getattr(self, "_resume", False))

        aa_cmd_parts = [
            shlex.quote((_REMOTE_BIN_DIR / "aa").as_posix()),
            "--home",
            shlex.quote(paths["home"].as_posix()),
            "exec",
            "--local",
            "--stdin",
            "--auto-approve",
            "always",
            "--on-question",
            "skip",
            "--timeout",
            str(self.options.timeout_sec),
            "--max-retries",
            str(self.options.max_retries),
            "--out",
            shlex.quote(out_dir.as_posix()),
        ]
        if resuming:
            aa_cmd_parts.extend(["--session", '"$ashe_resume_sid"'])
        if self.options.max_checkpoint_window_size is not None:
            aa_cmd_parts.extend(["--max-window", str(self.options.max_checkpoint_window_size)])
        effort = _normalize_effort(self.options.reasoning_effort)
        if effort is not None:
            aa_cmd_parts.extend(["--effort", shlex.quote(effort)])
        if self.options.temperature is not None:
            aa_cmd_parts.extend(["--temperature", str(self.options.temperature)])
        aa_cmd = " ".join(aa_cmd_parts)

        instr_shell_var = f"ashe_instr_{uuid.uuid4().hex}"
        instr_env_var = instr_shell_var.upper()
        run_env = {instr_env_var: instruction}
        pid_file_q = shlex.quote(paths["aa_pid"].as_posix())
        relay_pid_file_q = shlex.quote(paths["relay_pid"].as_posix())
        instr_file_q = shlex.quote(paths["instruction"].as_posix())
        sid_file_q = shlex.quote(paths["last_session_id"].as_posix())
        meta_file_q = shlex.quote((out_dir / "meta.json").as_posix())

        lines = [
            f'{instr_shell_var}="${instr_env_var}"',
            f"unset {instr_env_var}",
            f"mkdir -p {shlex.quote(out_dir.as_posix())}",
            f"rm -f {pid_file_q} {instr_file_q}",
            f'(umask 077 && printf "%s" "${instr_shell_var}" > {instr_file_q})',
            f"unset {instr_shell_var}",
        ]
        if resuming:
            lines.extend([
                'ashe_resume_sid=""',
                f'if [ -s {sid_file_q} ]; then ashe_resume_sid="$(cat {sid_file_q})"; fi',
                'if [ -z "$ashe_resume_sid" ]; then echo "resume requested without a recorded sessionId" >&2; exit 1; fi',
            ])

        if self.options.llm_socket:
            sock_q = shlex.quote(self.options.llm_socket)
            relay_py_q = shlex.quote(paths["relay_py"].as_posix())
            relay_pl_q = shlex.quote(paths["relay_pl"].as_posix())
            port_file_q = shlex.quote(paths["relay_port"].as_posix())
            relay_log_q = shlex.quote(paths["relay_log"].as_posix())
            tpl_q = shlex.quote(paths["config_template"].as_posix())
            cfg_q = shlex.quote(paths["config"].as_posix())
            provider_q = shlex.quote(_DEFAULT_PROVIDER_ID)
            placeholder_q = shlex.quote(PLACEHOLDER_BASE_URL)
            lines.extend([
                f"rm -f {port_file_q} {relay_pid_file_q} {relay_log_q} {cfg_q}",
                "if command -v python3 >/dev/null 2>&1; then",
                f"  python3 {relay_py_q} {sock_q} {port_file_q} {tpl_q} {cfg_q} {provider_q} > {relay_log_q} 2>&1 &",
                "elif command -v perl >/dev/null 2>&1; then",
                f"  perl {relay_pl_q} {sock_q} {port_file_q} {tpl_q} {cfg_q} {placeholder_q} > {relay_log_q} 2>&1 &",
                "else",
                '  echo "llm_socket requires python3 or perl inside the task container" >&2',
                "  exit 1",
                "fi",
                f'relay_pid=$!; printf "%s\\n" "$relay_pid" > {relay_pid_file_q}',
                f'trap \'if [ -n "${{aa_pid:-}}" ]; then kill -TERM "$aa_pid" 2>/dev/null || true; wait "$aa_pid" 2>/dev/null || true; fi; kill "$relay_pid" 2>/dev/null || true; rm -f {pid_file_q} {relay_pid_file_q} {instr_file_q}\' EXIT INT TERM',
                f'i=0; while [ ! -s {port_file_q} ] && [ $i -lt 100 ] && kill -0 "$relay_pid" 2>/dev/null; do sleep 0.05; i=$((i+1)); done',
                f'[ -s {port_file_q} ] || {{ echo "relay failed to start" >&2; [ -f {relay_log_q} ] && head -c 4096 {relay_log_q} >&2; exit 1; }}',
            ])
        else:
            lines.append(
                f'trap \'if [ -n "${{aa_pid:-}}" ]; then kill -TERM "$aa_pid" 2>/dev/null || true; wait "$aa_pid" 2>/dev/null || true; fi; rm -f {pid_file_q} {instr_file_q}\' EXIT INT TERM'
            )

        log_q = shlex.quote(exec_log.as_posix())
        lines.extend([
            f"{aa_cmd} < {instr_file_q} > {log_q} 2>&1 &",
            "aa_pid=$!",
            f'printf "%s\\n" "$aa_pid" > {pid_file_q}',
            'wait "$aa_pid"',
            "status=$?",
            'aa_pid=""',
            f"rm -f {pid_file_q} {instr_file_q}",
            f'if [ -s {meta_file_q} ]; then sed -n \'s/.*"sessionId":[[:space:]]*"\\([^"]*\\)".*/\\1/p\' {meta_file_q} | head -n 1 > {sid_file_q}; fi',
            f'if [ "$status" -ne 0 ]; then tail -c 8192 {log_q} >&2; exit "$status"; fi',
        ])
        command = "\n".join(lines)
        try:
            await self.exec_as_agent(environment, command=command, env=run_env)
        except asyncio.CancelledError:
            flush_cmd = "\n".join([
                f"if [ -s {pid_file_q} ]; then",
                f'  aa_pid="$(cat {pid_file_q})"',
                '  kill -TERM "$aa_pid" 2>/dev/null || true',
                '  i=0; while [ $i -lt 60 ] && kill -0 "$aa_pid" 2>/dev/null; do sleep 0.1; i=$((i+1)); done',
                f"  rm -f {pid_file_q}",
                "fi",
                f"if [ -s {relay_pid_file_q} ]; then kill \"$(cat {relay_pid_file_q})\" 2>/dev/null || true; rm -f {relay_pid_file_q}; fi",
                f"rm -f {instr_file_q}",
                f'if [ -s {meta_file_q} ]; then sed -n \'s/.*"sessionId":[[:space:]]*"\\([^"]*\\)".*/\\1/p\' {meta_file_q} | head -n 1 > {sid_file_q}; fi',
            ])
            try:
                await asyncio.shield(
                    asyncio.wait_for(
                        self.exec_as_agent(environment, command=flush_cmd),
                        timeout=8.0,
                    )
                )
            except Exception:
                pass
            raise

    def _export_atif(self, out_dir: Path) -> dict[str, Any]:
        bun_bin = _resolve_bun(self.options.bun_bin)
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-atif-") as tmp_dir:
            out_file = Path(tmp_dir) / "atif.json"
            args = [
                "export-atif",
                "--dir",
                str(out_dir),
                "--agent-name",
                self.name(),
                "--agent-version",
                self.version() or "unknown",
                "--out",
                str(out_file),
            ]
            if self.model_name:
                args.extend(["--default-model", self.model_name])
            _run_eval_cli(args, bun_bin=bun_bin, expect_json=False)
            return json.loads(out_file.read_text(encoding="utf-8"))

    @override
    def convert_trajectory(self, logs_dir: Path) -> Trajectory | None:
        out_dir = logs_dir / _OUT_SUBDIR
        if not (out_dir / "events.jsonl").is_file():
            return None
        exported = self._export_atif(out_dir)
        doc = exported.get("trajectory")
        if doc is None:
            return None
        return Trajectory.model_validate(doc)

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        out_dir = self.logs_dir / _OUT_SUBDIR
        trajectory_path = self.logs_dir / "trajectory.json"
        try:
            trajectory_path.unlink(missing_ok=True)
        except OSError:
            pass

        if not out_dir.is_dir():
            return

        try:
            exported = self._export_atif(out_dir)
        except Exception as exc:
            self.logger.warning(f"Failed to export AsheAgent ATIF trajectory: {exc}")
            exported = {}

        doc = exported.get("trajectory")
        if doc is not None:
            try:
                validated = Trajectory.model_validate(doc)
                trajectory_path.write_text(
                    format_trajectory_json(validated.to_json_dict()),
                    encoding="utf-8",
                )
            except Exception as exc:
                self.logger.warning(f"Failed to validate/write AsheAgent ATIF trajectory: {exc}")

        usage = exported.get("usage") if isinstance(exported.get("usage"), dict) else {}
        inp = int(usage.get("inputTokens") or 0)
        cached = int(usage.get("cachedTokens") or 0)
        out = int(usage.get("outputTokens") or 0)
        if inp or out or cached:
            context.n_input_tokens = inp
            context.n_cache_tokens = cached
            context.n_output_tokens = out
        by_model = usage.get("byModel")
        if isinstance(by_model, dict) and by_model:
            context.model_usage = {
                model: ModelUsage(
                    n_input_tokens=int(counts["n_input_tokens"]),
                    n_cache_tokens=int(counts["n_cache_tokens"]),
                    n_output_tokens=int(counts["n_output_tokens"]),
                )
                for model, counts in by_model.items()
            }

        try:
            bun_bin = _resolve_bun(self.options.bun_bin)
            task_label = (
                self.logs_dir.parent.name
                if self.logs_dir.name in ("agent", "user-agent")
                else self.logs_dir.name
            )
            with tempfile.TemporaryDirectory(prefix="ashe-harbor-sc-") as tmp_dir:
                sc_file = Path(tmp_dir) / "scorecard.json"
                sc_args = [
                    "scorecard",
                    "--dir",
                    str(out_dir),
                    "--task-id",
                    task_label,
                    "--write",
                    "--json",
                    "--out",
                    str(sc_file),
                ]
                for srv in self.mcp_servers:
                    sc_args.extend(["--mcp-server", srv.name])
                _run_eval_cli(sc_args, bun_bin=bun_bin, expect_json=False)
                card = json.loads(sc_file.read_text(encoding="utf-8"))
            metadata = dict(context.metadata or {})
            metadata["ashe_agent_scorecard"] = {
                "sessionId": card["sessionId"],
                "activity": card["activity"],
                "windows": card["windows"],
                "userTurns": card["interactive"]["userTurns"],
                "mainCalls": card["mainCalls"],
                "auxCalls": card["auxCalls"],
                "cacheHitPct": card["totalTokens"]["cacheHitPct"],
                "maxWindowInputTokens": card["maxWindowInputTokens"],
                "maxWindowOvershoot": card["maxWindowOvershoot"],
                "postRolloverRereadThrash": card["compaction"]["postRolloverRereadThrash"],
                "hallucinatedTools": card["tools"]["hallucinatedCount"],
                "clearings": card["compaction"]["clearings"],
                "validationFails": card["compaction"]["validationFails"],
                "handoffs": card["timeline"]["handoffEntries"],
                "decisionEntries": card["timeline"]["decisionEntries"],
                "unresolvedEntries": card["timeline"]["unresolvedEntries"],
                "resolvedEntries": card["timeline"]["resolvedEntries"],
                "runErrors": card["compaction"]["runErrors"],
                "worstRolloverSec": card["compaction"]["worstRolloverSec"],
            }
            context.metadata = metadata
        except Exception as exc:
            self.logger.warning(f"Failed to compute AsheAgent scorecard: {exc}")
