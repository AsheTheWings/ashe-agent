"""Tests for AsheAgent (Harbor 0.28.0), UnixLlmBridge, and in-container TCP relay."""

from __future__ import annotations

import asyncio
import http.client
import http.server
import json
import os
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path, PurePosixPath
from typing import Any

from harbor.agents.agent_auth_resolution import MissingModelCredentialError
from harbor.agents.protocols import ACPAgentMixin
from harbor.bridges.acp import build_acpx_config
from harbor.environments.base import ExecResult
from harbor.models.agent.context import AgentContext
from harbor.models.bridge import BridgeKind
from harbor.models.task.config import MCPServerConfig
from harbor.models.trajectories import Trajectory

from ashe_agent_harbor.agent import AsheAgent
from ashe_agent_harbor.bridge import (
    CONTAINER_PERL_RELAY_SCRIPT,
    CONTAINER_RELAY_SCRIPT,
    PLACEHOLDER_BASE_URL,
    BridgeError,
    UnixLlmBridge,
    read_owner_only_secret,
    write_owner_only_secret,
)
from ashe_agent_harbor.runner import (
    build_harbor_command,
    parse_args as parse_runner_args,
    patch_task_toml_agent_offline,
    stage_agent_offline_tasks,
)


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: Path, timeout: float = 5.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = str(socket_path)

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


class _MockResponsesServer:
    def __init__(self) -> None:
        self.received: list[dict[str, object]] = []
        self.sse_release_second_chunk = threading.Event()
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _format: str, *_args: object) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw_body = self.rfile.read(length) if length else b""
                payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
                parent.received.append({
                    "path": self.path,
                    "authorization": self.headers.get("Authorization"),
                    "body": payload,
                })
                if payload.get("truncate_mid_stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    first = b"hello"
                    self.wfile.write(f"{len(first):x}\r\n".encode("ascii") + first + b"\r\n")
                    self.wfile.flush()
                    # Drop the connection without the terminating 0-chunk to trigger IncompleteRead
                    self.close_connection = True
                    return

                if payload.get("stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    first = b'data: {"type":"response.output_text.delta","delta":"hello "}\n\n'
                    self.wfile.write(f"{len(first):x}\r\n".encode("ascii") + first + b"\r\n")
                    self.wfile.flush()
                    parent.sse_release_second_chunk.wait(timeout=5.0)
                    second = b'data: {"type":"response.completed","response":{"id":"resp-1"}}\n\n'
                    self.wfile.write(f"{len(second):x}\r\n".encode("ascii") + second + b"\r\n0\r\n\r\n")
                    self.wfile.flush()
                    return

                out = json.dumps({"id": "resp-sync", "echo": payload.get("input")}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(out)

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)

    def __enter__(self) -> "_MockResponsesServer":
        self.thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class _FakeEnvironment:
    def __init__(self) -> None:
        self.uploads: dict[str, bytes] = {}
        self.commands: list[dict[str, Any]] = []
        self.default_user: str | None = "agent"

    async def upload_file(self, source_path: Path | str, target_path: str) -> None:
        self.uploads[target_path] = Path(source_path).read_bytes()

    async def exec(
        self,
        command: str,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        timeout_sec: int | None = None,
        user: str | int | None = None,
    ) -> ExecResult:
        self.commands.append({"command": command, "cwd": cwd, "env": env, "user": user})
        if "ASHE_AGENT_ID" in command:
            return ExecResult(stdout="\nASHE_AGENT_ID 1000 1000\nASHE_AGENT_CWD /app\n", stderr="", return_code=0)
        if "--version" in command:
            return ExecResult(stdout="aa 7c4c8501da7a47651485e7984e7ab9b5b747a5c6\n", stderr="", return_code=0)
        return ExecResult(stdout="", stderr="", return_code=0)


class BridgeAndRelayTest(unittest.TestCase):
    def test_secret_file_permissions_and_refusals(self):
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-sec-") as tmp:
            root = Path(tmp)
            secret = root / "token"
            write_owner_only_secret(secret, "synthetic-token-123")
            self.assertEqual(os.stat(secret).st_mode & 0o777, 0o600)
            self.assertEqual(read_owner_only_secret(secret, label="token"), "synthetic-token-123")

            with self.assertRaisesRegex(BridgeError, "does not exist"):
                read_owner_only_secret(root / "missing", label="token")

            link = root / "link"
            link.symlink_to(secret)
            with self.assertRaisesRegex(BridgeError, "regular non-symlink"):
                read_owner_only_secret(link, label="token")

            world = root / "world"
            world.write_text("synthetic", encoding="utf-8")
            os.chmod(world, 0o644)
            with self.assertRaisesRegex(BridgeError, "0600"):
                read_owner_only_secret(world, label="token")

            multiline = root / "multiline"
            multiline.write_text("a\nb", encoding="utf-8")
            os.chmod(multiline, 0o600)
            with self.assertRaisesRegex(BridgeError, "single non-empty line"):
                read_owner_only_secret(multiline, label="token")

    def test_bridge_auth_limits_streaming_mid_stream_truncation_and_relay(self):
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-br-") as tmp, _MockResponsesServer() as upstream:
            root = Path(tmp)
            sock_path = root / "llm.sock"
            # Trailing slash on upstream URL still resolves to /v1/responses
            with UnixLlmBridge(
                socket_path=sock_path,
                upstream_url=f"http://127.0.0.1:{upstream.port}/",
                upstream_api_key="real-upstream-synthetic-key",
                client_token="ephemeral-bridge-token",
                max_request_bytes=1024,
            ):
                # 401 on wrong token
                conn = _UnixHTTPConnection(sock_path)
                conn.request("POST", "/v1/responses", body=b"{}", headers={"Authorization": "Bearer wrong"})
                self.assertEqual(conn.getresponse().status, 401)
                conn.close()

                # 403 on wrong method/path
                for method, path in (("GET", "/v1/responses"), ("POST", "/v1/models")):
                    conn = _UnixHTTPConnection(sock_path)
                    conn.request(method, path, body=b"{}", headers={"Authorization": "Bearer ephemeral-bridge-token"})
                    self.assertEqual(conn.getresponse().status, 403)
                    conn.close()

                # 413 on oversized body (server may send 413 and close before client finishes writing body)
                conn = _UnixHTTPConnection(sock_path)
                try:
                    conn.request("POST", "/v1/responses", body=b"x" * 2048, headers={"Authorization": "Bearer ephemeral-bridge-token"})
                except BrokenPipeError:
                    pass
                self.assertEqual(conn.getresponse().status, 413)
                conn.close()

                # Chunked request + 100-continue + upstream key substitution
                raw_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                raw_sock.settimeout(5.0)
                raw_sock.connect(str(sock_path))
                chunk_body = b'{"input":"chunked-ok"}'
                raw_sock.sendall(
                    b"POST /v1/responses HTTP/1.1\r\n"
                    b"Host: localhost\r\n"
                    b"Authorization: Bearer ephemeral-bridge-token\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Transfer-Encoding: chunked\r\n"
                    b"Expect: 100-continue\r\n\r\n"
                )
                self.assertIn(b"100 Continue", raw_sock.recv(1024))
                raw_sock.sendall(f"{len(chunk_body):x}\r\n".encode("ascii") + chunk_body + b"\r\n0\r\n\r\n")
                reply = b""
                while chunk := raw_sock.recv(4096):
                    reply += chunk
                raw_sock.close()
                self.assertIn(b"200 OK", reply)
                self.assertIn(b'"echo": "chunked-ok"', reply)
                self.assertEqual(upstream.received[-1]["path"], "/v1/responses")
                self.assertEqual(upstream.received[-1]["authorization"], "Bearer real-upstream-synthetic-key")

                # Mid-stream truncation MUST NOT inject an HTTP/1.1 502 after 200 OK headers were sent
                raw_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                raw_sock.settimeout(5.0)
                raw_sock.connect(str(sock_path))
                trunc_body = b'{"truncate_mid_stream":true}'
                raw_sock.sendall(
                    b"POST /v1/responses HTTP/1.1\r\n"
                    b"Host: localhost\r\n"
                    b"Authorization: Bearer ephemeral-bridge-token\r\n"
                    b"Content-Type: application/json\r\n"
                    + f"Content-Length: {len(trunc_body)}\r\n\r\n".encode("ascii")
                    + trunc_body
                )
                trunc_reply = b""
                while chunk := raw_sock.recv(4096):
                    trunc_reply += chunk
                raw_sock.close()
                self.assertIn(b"HTTP/1.1 200 OK", trunc_reply)
                self.assertIn(b"hello", trunc_reply)
                self.assertNotIn(b"502 Bad Gateway", trunc_reply)

                # Non-buffered SSE streaming
                conn = _UnixHTTPConnection(sock_path)
                conn.request(
                    "POST",
                    "/v1/responses",
                    body=json.dumps({"stream": True}).encode("utf-8"),
                    headers={"Authorization": "Bearer ephemeral-bridge-token", "Content-Type": "application/json"},
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertIn(b'"delta":"hello "', resp.read1(4096))
                upstream.sse_release_second_chunk.set()
                self.assertIn(b'"type":"response.completed"', resp.read())
                conn.close()

                # Container relay patches config.json (0600) and forwards TCP -> Unix socket
                port_file = root / "relay.port"
                tpl_file = root / "config.template.json"
                cfg_file = root / "config.json"
                tpl_file.write_text(json.dumps({"providers": {"harbor": {"baseURL": "http://127.0.0.1:1/v1"}}}), encoding="utf-8")
                relay_ns: dict[str, object] = {}
                exec(compile(CONTAINER_RELAY_SCRIPT, "<relay>", "exec"), relay_ns)
                stop_event = threading.Event()
                relay_thread = threading.Thread(
                    target=relay_ns["serve"],
                    args=(str(sock_path), str(port_file), stop_event, str(tpl_file), str(cfg_file), "harbor"),
                    daemon=True,
                )
                relay_thread.start()
                try:
                    deadline = time.monotonic() + 5.0
                    port = 0
                    while time.monotonic() < deadline:
                        if port_file.is_file():
                            text = port_file.read_text(encoding="utf-8").strip()
                            if text.isdigit():
                                port = int(text)
                                break
                        time.sleep(0.01)
                    self.assertGreater(port, 0)
                    self.assertEqual(os.stat(cfg_file).st_mode & 0o777, 0o600)
                    self.assertEqual(
                        json.loads(cfg_file.read_text(encoding="utf-8"))["providers"]["harbor"]["baseURL"],
                        f"http://127.0.0.1:{port}/v1",
                    )
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
                    conn.request(
                        "POST",
                        "/v1/responses",
                        body=json.dumps({"input": "via-relay"}).encode("utf-8"),
                        headers={"Authorization": "Bearer ephemeral-bridge-token", "Content-Type": "application/json"},
                    )
                    self.assertEqual(json.loads(conn.getresponse().read().decode("utf-8"))["echo"], "via-relay")
                    conn.close()
                finally:
                    stop_event.set()
                    relay_thread.join(timeout=5)

                # Perl fallback relay patches config.json (0600) and forwards TCP -> Unix socket + SSE
                pl_script = root / "relay.pl"
                pl_script.write_text(CONTAINER_PERL_RELAY_SCRIPT, encoding="utf-8")
                pl_port_file = root / "relay-pl.port"
                pl_tpl_file = root / "config-pl.template.json"
                pl_cfg_file = root / "config-pl.json"
                pl_tpl_file.write_text(
                    json.dumps({"providers": {"harbor": {"baseURL": PLACEHOLDER_BASE_URL}}}),
                    encoding="utf-8",
                )
                with subprocess.Popen(
                    [
                        "perl",
                        str(pl_script),
                        str(sock_path),
                        str(pl_port_file),
                        str(pl_tpl_file),
                        str(pl_cfg_file),
                        PLACEHOLDER_BASE_URL,
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                ) as pl_proc:
                    try:
                        deadline = time.monotonic() + 5.0
                        pl_port = 0
                        while time.monotonic() < deadline:
                            if pl_port_file.is_file():
                                text = pl_port_file.read_text(encoding="utf-8").strip()
                                if text.isdigit():
                                    pl_port = int(text)
                                    break
                            time.sleep(0.02)
                        self.assertGreater(pl_port, 0, f"perl relay failed: {pl_proc.poll()}")
                        self.assertEqual(os.stat(pl_cfg_file).st_mode & 0o777, 0o600)
                        self.assertEqual(
                            json.loads(pl_cfg_file.read_text(encoding="utf-8"))["providers"]["harbor"]["baseURL"],
                            f"http://127.0.0.1:{pl_port}/v1",
                        )
                        conn = http.client.HTTPConnection("127.0.0.1", pl_port, timeout=5.0)
                        conn.request(
                            "POST",
                            "/v1/responses",
                            body=json.dumps({"input": "via-perl-relay"}).encode("utf-8"),
                            headers={"Authorization": "Bearer ephemeral-bridge-token", "Content-Type": "application/json"},
                        )
                        self.assertEqual(json.loads(conn.getresponse().read().decode("utf-8"))["echo"], "via-perl-relay")
                        conn.close()
                    finally:
                        pl_proc.terminate()
                        pl_proc.wait(timeout=5)


class AsheAgentHarborTest(unittest.TestCase):
    def _make_fake_bin_dir(self, root: Path) -> Path:
        bin_dir = root / "bin"
        bin_dir.mkdir(parents=True, exist_ok=True)
        (bin_dir / "ashe-agent").write_bytes(b"#!/bin/sh\necho AsheAgent 7c4c8501\n")
        return bin_dir

    def test_credential_isolation_across_direct_and_socket_modes(self):
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-auth-") as tmp:
            root = Path(tmp)
            bin_dir = self._make_fake_bin_dir(root)
            logs_dir = root / "logs"
            logs_dir.mkdir()
            token_file = root / "bridge.token"
            write_owner_only_secret(token_file, "ephemeral-bridge-token")

            # Socket mode REQUIRES llm_token_file (never falls back to OPENAI_API_KEY)
            with self.assertRaisesRegex(ValueError, "llm_token_file"):
                AsheAgent.preflight({"bin_dir": str(bin_dir), "llm_socket": "/run/ashe-llm/llm.sock"})

            sock_conn = AsheAgent.resolve_model_connection_config(
                "openai/gpt-5.4",
                resolve_env=lambda *names: ("OPENAI_API_KEY", "sk-host") if "OPENAI_API_KEY" in names else ("OPENAI_BASE_URL", "http://ambient.test/v1") if "OPENAI_BASE_URL" in names else None,
                kwargs={"llm_socket": "/run/ashe-llm/llm.sock", "llm_token_file": str(token_file)},
            )
            self.assertIsNone(sock_conn.api_key)
            self.assertIsNone(sock_conn.resolved_base_url)
            self.assertIsNone(sock_conn.inferred_base_url)
            self.assertIsNone(sock_conn.user_supplied_base_url)
            self.assertFalse(sock_conn.can_configure_base_url)
            with self.assertRaises(MissingModelCredentialError):
                AsheAgent.check_model_credentials(
                    sock_conn,
                    kwargs={"llm_socket": "/run/ashe-llm/llm.sock"},
                    env=lambda *_n: ("OPENAI_API_KEY", "sk-host"),
                )

            # Direct mode: extra_env strips OPENAI_API_KEY / OPENAI_BASE_URL / custom api-key-name, preserves unrelated vars
            direct_agent = AsheAgent(
                logs_dir=logs_dir,
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                extra_env={"OPENAI_API_KEY": "sk-direct", "OPENAI_BASE_URL": "http://127.0.0.1:9999/v1", "CUSTOM_VAR": "keep"},
            )
            self.assertEqual(direct_agent.extra_env, {"CUSTOM_VAR": "keep"})
            self.assertEqual(direct_agent._resolved_api_key_bytes(), "sk-direct")

            # Socket mode: extra_env strips OPENAI_API_KEY & OPENAI_BASE_URL, and execution connection ignores ambient base URL
            sock_agent = AsheAgent(
                logs_dir=logs_dir,
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                llm_socket="/run/ashe-llm/llm.sock",
                llm_token_file=str(token_file),
                extra_env={"OPENAI_API_KEY": "sk-host-secret", "OPENAI_BASE_URL": "http://ambient.test/v1", "FOO": "bar"},
            )
            self.assertEqual(sock_agent.extra_env, {"FOO": "bar"})
            self.assertIsNone(sock_agent.model_connection.resolved_base_url)
            self.assertIsNone(sock_agent.model_connection.inferred_base_url)
            self.assertEqual(sock_agent._resolved_api_key_bytes(), "ephemeral-bridge-token")

    def test_install_configure_run_mcp_headers_and_post_run_atif_validation(self):
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-run-") as tmp:
            root = Path(tmp)
            bin_dir = self._make_fake_bin_dir(root)
            logs_dir = root / "logs"
            logs_dir.mkdir()
            token_file = root / "bridge.token"
            write_owner_only_secret(token_file, "synthetic-bridge-token")

            agent = AsheAgent(
                logs_dir=logs_dir,
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                llm_socket="/run/ashe-llm/llm.sock",
                llm_token_file=str(token_file),
                context_limit=300_000,
                max_checkpoint_window_size=260_000,
                reasoning_effort="high",
                reasoning_efforts="low,high,max",
                extra_env={"JIRA_TOKEN": "mcp-tok", "KEEP_ME": "yes"},
                mcp_servers=[
                    MCPServerConfig(
                        name="jira",
                        transport="streamable-http",
                        url="https://mcp.example.test/mcp",
                        headers={"Authorization": "Bearer ${JIRA_TOKEN}"},
                    )
                ],
            )
            self.assertEqual(agent.extra_env, {"KEEP_ME": "yes"})
            env = _FakeEnvironment()

            asyncio.run(agent.install(env))
            self.assertIn("/installed-agent/bin/ashe-agent", env.uploads)
            self.assertNotIn("/installed-agent/bin/aa", env.uploads)
            install_cmd = env.commands[-1]["command"]
            self.assertIn("exec /installed-agent/bin/ashe-agent __cli \"$@\"", install_cmd)
            self.assertIn("/usr/local/bin/aa", install_cmd)

            asyncio.run(agent.configure(env))
            self.assertEqual(env.uploads["/installed-agent/ashe-agent-home/api-key"], b"synthetic-bridge-token")
            agents_md = env.uploads["/installed-agent/ashe-agent-home/AGENTS.md"].decode("utf-8")
            self.assertIn("`/app`", agents_md)
            self.assertIn('workdir: "/app"', agents_md)
            self.assertIn("`research/`, `timelines/`, `memory/`, and `scratch/`", agents_md)
            self.assertEqual(
                env.uploads["/installed-agent/ashe-agent-home/secrets/mcp-0.headers"],
                b"Authorization: Bearer mcp-tok",
            )
            tpl = json.loads(env.uploads["/installed-agent/ashe-agent-home/config.template.json"].decode("utf-8"))
            self.assertEqual(tpl["defaultModel"], "harbor/gpt-5.4")
            self.assertEqual(tpl["providers"]["harbor"]["models"]["gpt-5.4"]["maxCheckpointWindowSize"], 260_000)
            self.assertEqual(
                tpl["providers"]["harbor"]["models"]["gpt-5.4"]["capabilities"]["reasoning"]["efforts"],
                ["low", "high", "max"],
            )
            self.assertIn("/installed-agent/ashe-agent-home/relay.py", env.uploads)
            self.assertIn("/installed-agent/ashe-agent-home/relay.pl", env.uploads)

            ctx = AgentContext()
            asyncio.run(agent.run("Create /app/ok.txt", env, ctx))
            run_cmd = env.commands[-1]
            self.assertIn("exec --local --stdin", run_cmd["command"])
            self.assertIn("--max-window 260000", run_cmd["command"])
            self.assertIn("--effort high", run_cmd["command"])
            self.assertNotIn("Create /app/ok.txt", run_cmd["command"])
            syntax = subprocess.run(
                ["bash", "-n"],
                input=f"(set -o pipefail) 2>/dev/null && set -o pipefail; {run_cmd['command']}",
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(syntax.returncode, 0, f"invalid shell syntax: {syntax.stderr}")

            out_dir = logs_dir / "ashe-agent"
            out_dir.mkdir(parents=True)
            auth = {"sessionId": "s-42", "title": "untitled", "model": {"id": "harbor/gpt-5.4", "temperature": None, "reasoningEffort": None}}
            own = {"kind": "local"}
            (out_dir / "events.jsonl").write_text(
                "\n".join([
                    json.dumps({"sessionId": "s-42", "seq": 1, "timestamp": 1_700_000_000_000, "event": {"type": "ITEM_COMPLETED", "item": {"id": "i1", "contentId": "c-i1", "position": 1, "turnId": "r1", "authorship": auth, "ownership": own, "createdAt": 1_700_000_000_000, "kind": "user", "inputId": "i1", "sender": {"kind": "token", "tokenId": "tok-1", "name": "eval"}, "parts": [{"kind": "text", "text": "Create /app/ok.txt"}]}}}),
                    json.dumps({"sessionId": "s-42", "seq": 2, "timestamp": 1_700_000_001_000, "event": {"type": "MODEL_CALL_STARTED", "runId": "r1", "modelCallId": "c1", "ordinal": 1}}),
                    json.dumps({"sessionId": "s-42", "seq": 3, "timestamp": 1_700_000_001_100, "event": {"type": "ITEM_STARTED", "item": {"id": "it-tc1", "contentId": None, "position": None, "turnId": "r1", "authorship": auth, "ownership": own, "createdAt": 1_700_000_001_100, "kind": "tool", "tool": {"id": "tc1", "modelCallId": "c1", "providerCallId": "tc1", "parentInvocationId": None, "name": "jira_lookup", "arguments": {"id": "arg-tc1", "kind": "structured", "value": ""}, "startedAt": None, "settledAt": None, "outcome": None, "result": None, "captures": []}}}}),
                    json.dumps({"sessionId": "s-42", "seq": 4, "timestamp": 1_700_000_001_200, "event": {"type": "ITEM_DELTA", "modelCallId": "c1", "itemId": "it-tc1", "field": "tool_args", "delta": '{"id":"1"}'}}),
                    json.dumps({"sessionId": "s-42", "seq": 5, "timestamp": 1_700_000_001_500, "event": {"type": "ITEM_COMPLETED", "item": {"id": "it-tc1", "contentId": "c-tc1", "position": 2, "turnId": "r1", "authorship": auth, "ownership": own, "createdAt": 1_700_000_001_500, "kind": "tool", "tool": {"id": "tc1", "modelCallId": "c1", "providerCallId": "tc1", "parentInvocationId": None, "name": "jira_lookup", "arguments": {"id": "arg-tc1", "kind": "structured", "value": {"id": "1"}}, "startedAt": 1_700_000_001_200, "settledAt": 1_700_000_001_500, "outcome": "success", "result": {"content": [{"id": "rt-1", "kind": "text", "text": "ok"}], "structured": None}, "captures": []}}}}),
                    json.dumps({"sessionId": "s-42", "seq": 6, "timestamp": 1_700_000_002_000, "event": {"type": "MODEL_CALL_STARTED", "runId": "r1", "modelCallId": "c2", "ordinal": 2}}),
                    json.dumps({"sessionId": "s-42", "seq": 7, "timestamp": 1_700_000_002_100, "event": {"type": "ITEM_DELTA", "modelCallId": "c2", "itemId": "m2", "field": "text", "delta": "Created /app/ok.txt."}}),
                ]) + "\n",
                encoding="utf-8",
            )
            (out_dir / "observe.json").write_text(
                json.dumps({
                    "sessionId": "s-42",
                    "selection": {"title": None, "model": {"id": "harbor/gpt-5.4", "temperature": None, "reasoningEffort": None}, "maxCheckpointWindowSize": None},
                    "checkpointWindow": {"position": 1, "checkpointWindowSize": 2400, "maxCheckpointWindowSize": 260_000, "reserve": 40_000, "latestSnapshotId": None},
                    "execution": {"activity": "idle"},
                }),
                encoding="utf-8",
            )
            (out_dir / "timelines.json").write_text(json.dumps({"primaryTimeline": [], "secondaryTimelines": [], "trimmedOpenCount": 0}), encoding="utf-8")
            (out_dir / "windows.json").write_text(json.dumps({"checkpointWindows": [{"position": 1}], "latestSnapshotId": None}), encoding="utf-8")
            (out_dir / "snapshots.json").write_text(
                json.dumps([
                    {"modelCallId": "c1", "toolCount": 29, "checkpointWindowPosition": 1},
                    {"modelCallId": "c2", "toolCount": 29, "checkpointWindowPosition": 1},
                ]),
                encoding="utf-8",
            )
            (out_dir / "usage.json").write_text(
                json.dumps({
                    "c1": {"modelCallId": "c1", "providerUsage": {"inputTokens": 2000, "cachedTokens": 500, "outputTokens": 80, "reasoningTokens": None, "totalTokens": 2080}},
                    "c2": {"modelCallId": "c2", "providerUsage": {"inputTokens": 2400, "cachedTokens": 1800, "outputTokens": 40, "reasoningTokens": None, "totalTokens": 2440}},
                }),
                encoding="utf-8",
            )
            (out_dir / "meta.json").write_text(json.dumps({"sessionId": "s-42", "elapsedSec": 2.5, "retries": 0, "error": None}), encoding="utf-8")

            agent._version = "7c4c8501da7a47651485e7984e7ab9b5b747a5c6"
            converted = agent.convert_trajectory(logs_dir)
            self.assertIsInstance(converted, Trajectory)

            # Large (>256 KiB) trajectory must export cleanly without stdout pipe truncation
            big_events = (out_dir / "events.jsonl").read_text(encoding="utf-8")
            big_events += (
                json.dumps({
                    "sessionId": "s-42",
                    "seq": 8,
                    "timestamp": 1_700_000_002_200,
                    "event": {
                        "type": "ITEM_DELTA",
                        "modelCallId": "c2",
                        "itemId": "m2",
                        "field": "text",
                        "delta": "x" * 300_000,
                    },
                })
                + "\n"
            )
            (out_dir / "events.jsonl").write_text(big_events, encoding="utf-8")

            agent.populate_context_post_run(ctx)
            traj = Trajectory.model_validate_json((logs_dir / "trajectory.json").read_text(encoding="utf-8"))
            self.assertEqual(traj.schema_version, "ATIF-v1.8")
            self.assertGreater(len((logs_dir / "trajectory.json").read_text(encoding="utf-8")), 300_000)
            self.assertEqual(ctx.n_input_tokens, 4400)
            self.assertEqual(ctx.n_cache_tokens, 2300)
            self.assertEqual(ctx.n_output_tokens, 120)
            self.assertEqual(ctx.metadata["ashe_agent_scorecard"]["hallucinatedTools"], 0)

    def test_runner_build_harbor_command_and_whitespace_effort_normalization(self):
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-runner-") as tmp:
            root = Path(tmp)
            bin_dir = self._make_fake_bin_dir(root)
            logs_dir = root / "logs"
            logs_dir.mkdir()
            token_file = root / "bridge.token"
            write_owner_only_secret(token_file, "synthetic-bridge-token")

            # Whitespace-only effort omits --effort from aa exec
            agent = AsheAgent(
                logs_dir=logs_dir,
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                llm_socket="/run/ashe-llm/llm.sock",
                llm_token_file=str(token_file),
                reasoning_effort="   ",
            )
            env = _FakeEnvironment()
            asyncio.run(agent.run("Check", env, AgentContext()))
            self.assertNotIn("--effort", env.commands[-1]["command"])

            parsed = parse_runner_args([
                "-p",
                "/tmp/tasks",
                "-i",
                "db-wal-recovery",
                "-m",
                "openai/vendor/model-x",
                "--upstream",
                "http://127.0.0.1:8080/v1",
                "--api-key-file",
                str(token_file),
                "-o",
                str(root / "jobs"),
                "--job-name",
                "baseline",
                "--offline",
                "--bin-dir",
                str(bin_dir),
                "--max-window",
                "260000",
                "--effort",
                "max",
                "--efforts",
                "low,high,max",
                "-n",
                "2",
                "-k",
                "3",
            ])
            cmd = build_harbor_command(
                parsed,
                harbor_bin="/usr/bin/harbor",
                socket_dir=root / "llm",
                token_file=token_file,
            )
            self.assertIn("--extra-docker-compose", cmd)
            self.assertIn("reasoning_efforts=low,high,max", cmd)
            self.assertIn("max_checkpoint_window_size=260000", cmd)
            self.assertIn("--job-name", cmd)
            self.assertIn("baseline", cmd)
            self.assertIn("-i", cmd)
            self.assertIn("db-wal-recovery", cmd)

            # Phase-scoped --agent-offline stages only matching tasks and enforces [agent] no-network / [verifier] public
            dataset = root / "tb-sample"
            for name in ("alpha", "beta"):
                tdir = dataset / name
                tdir.mkdir(parents=True)
                (tdir / "task.toml").write_text(
                    'schema_version = "1.1"\n'
                    f'[task]\nname = "suite/{name}"\n'
                    "[agent]\ntimeout_sec = 900.0\n"
                    'network_mode = "allowlist"\nallowed_hosts = ["example.com"]\n'
                    "[verifier]\ntimeout_sec = 900.0\n"
                    "[environment]\nallow_internet = true\n",
                    encoding="utf-8",
                )
                (tdir / "instruction.md").write_text(f"Solve {name}\n", encoding="utf-8")
            patched = patch_task_toml_agent_offline((dataset / "alpha" / "task.toml").read_text(encoding="utf-8"))
            self.assertIn('network_mode = "no-network"', patched)
            self.assertIn('network_mode = "public"', patched)
            self.assertNotIn("allowed_hosts", patched)
            staged = stage_agent_offline_tasks(dataset, root / "staged", include_patterns=["alpha"])
            self.assertTrue((staged / "alpha" / "task.toml").is_file())
            self.assertFalse((staged / "beta").exists())

            # Multi-step task.toml with [[steps]] and per-step [steps.agent]/[steps.verifier] overrides
            import tomllib

            multi_toml = (
                'schema_version = "1.1"\n'
                "[verifier]\ntimeout_sec = 900.0\n"
                'network_mode = "allowlist"\nallowed_hosts = ["pypi.org"]\n'
                "[agent]\ntimeout_sec = 900.0\n"
                "[[steps]]\nname = \"turn1\"\n"
                "[steps.agent]\nnetwork_mode = \"public\"\nallowed_hosts = [\"example.com\"]\n"
                "[steps.verifier]\nnetwork_mode = \"no-network\"\nallowed_hosts = [\"blocked.test\"]\n"
            )
            patched_multi = tomllib.loads(patch_task_toml_agent_offline(multi_toml))
            self.assertEqual(patched_multi["agent"]["network_mode"], "no-network")
            self.assertNotIn("allowed_hosts", patched_multi["agent"])
            self.assertEqual(patched_multi["verifier"]["network_mode"], "public")
            self.assertNotIn("allowed_hosts", patched_multi["verifier"])
            self.assertEqual(patched_multi["steps"][0]["agent"]["network_mode"], "no-network")
            self.assertNotIn("allowed_hosts", patched_multi["steps"][0]["agent"])
            self.assertEqual(patched_multi["steps"][0]["verifier"]["network_mode"], "public")
            self.assertNotIn("allowed_hosts", patched_multi["steps"][0]["verifier"])
            self.assertNotIn("network_mode", patched_multi["steps"][0])

    def test_acp_mixin_role_isolation_resume_timeout_flush_and_runner_bridge_flags(self):
        with tempfile.TemporaryDirectory(prefix="ashe-harbor-acp-") as tmp:
            root = Path(tmp)
            bin_dir = self._make_fake_bin_dir(root)
            agent_logs = root / "agent"
            user_logs = root / "user-agent"
            agent_logs.mkdir()
            user_logs.mkdir()
            token_file = root / "bridge.token"
            write_owner_only_secret(token_file, "synthetic-bridge-token")

            target_agent = AsheAgent(
                logs_dir=agent_logs,
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                llm_socket="/run/ashe-llm/llm.sock",
                llm_token_file=str(token_file),
                max_checkpoint_window_size=256_000,
                reasoning_effort="high",
                temperature=0.2,
            )
            user_agent = AsheAgent(
                logs_dir=user_logs,
                environment_logs_dir=PurePosixPath("/logs/user-agent"),
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                llm_socket="/run/ashe-llm/llm.sock",
                llm_token_file=str(token_file),
            )

            self.assertIsInstance(target_agent, ACPAgentMixin)
            self.assertTrue(target_agent.capabilities.resume)
            self.assertIn(BridgeKind.ACP, target_agent.capabilities.bridges)
            self.assertEqual(target_agent.acp_env(), {})

            # extra_env_for_bridge(BridgeKind.ACP) strips provider keys, base URLs, custom key names, and MCP header secrets
            mcp_srv = MCPServerConfig(
                name="jira",
                transport="streamable-http",
                url="https://mcp.example.test",
                headers={"Authorization": "Bearer ${JIRA_TOKEN}"},
            )
            direct_bridge_agent = AsheAgent(
                logs_dir=agent_logs,
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                base_url="http://127.0.0.1:9000/v1",
                model_api_key_name="CUSTOM_API_KEY",
                extra_env={
                    "OPENAI_API_KEY": "sk-direct-secret",
                    "CUSTOM_API_KEY": "sk-custom-secret",
                    "OPENAI_BASE_URL": "http://secret.test/v1",
                    "JIRA_TOKEN": "mcp-secret",
                    "SAFE_FLAG": "keep-me",
                },
                mcp_servers=[mcp_srv],
            )
            self.assertEqual(direct_bridge_agent.extra_env_for_bridge(BridgeKind.ACP), {"SAFE_FLAG": "keep-me"})
            socket_bridge_agent = AsheAgent(
                logs_dir=agent_logs,
                model_name="openai/gpt-5.4",
                bin_dir=str(bin_dir),
                llm_socket="/run/ashe-llm/llm.sock",
                llm_token_file=str(token_file),
                extra_env={
                    "OPENAI_API_KEY": "sk-socket-secret",
                    "OPENAI_BASE_URL": "http://secret.test/v1",
                    "JIRA_TOKEN": "mcp-secret",
                    "SAFE_FLAG": "keep-socket",
                },
                mcp_servers=[mcp_srv],
            )
            self.assertEqual(socket_bridge_agent.extra_env_for_bridge(BridgeKind.ACP), {"SAFE_FLAG": "keep-socket"})

            # user-agent populate_context_post_run derives task_label from trial directory (not "user-agent")
            user_out = user_logs / "ashe-agent"
            user_out.mkdir(parents=True)
            (user_out / "events.jsonl").write_text("", encoding="utf-8")
            (user_out / "meta.json").write_text(json.dumps({"sessionId": "s-user", "elapsedSec": 1, "retries": 0}), encoding="utf-8")
            (user_out / "observe.json").write_text(json.dumps({"execution": {"activity": "idle"}}), encoding="utf-8")
            (user_out / "timelines.json").write_text(json.dumps({"primaryTimeline": [], "secondaryTimelines": [], "trimmedOpenCount": 0}), encoding="utf-8")
            (user_out / "windows.json").write_text(json.dumps({"checkpointWindows": [{"position": 1}]}), encoding="utf-8")
            (user_out / "snapshots.json").write_text("[]", encoding="utf-8")
            (user_out / "usage.json").write_text("{}", encoding="utf-8")
            user_ctx = AgentContext()
            user_agent.populate_context_post_run(user_ctx)
            user_card = json.loads((user_out / "scorecard.json").read_text(encoding="utf-8"))
            self.assertEqual(user_card["taskId"], root.name)

            acp_cmd = target_agent.acp_command()
            self.assertEqual(acp_cmd[:5], ["/installed-agent/bin/aa", "--home", "/installed-agent/ashe-agent-home", "acp", "--local"])
            self.assertIn("--auto-approve", acp_cmd)
            self.assertIn("--on-question", acp_cmd)
            self.assertIn("surface", acp_cmd)
            self.assertIn("--out", acp_cmd)
            self.assertIn("/logs/agent/ashe-agent", acp_cmd)
            self.assertIn("--max-window", acp_cmd)
            self.assertIn("256000", acp_cmd)
            self.assertIn("--effort", acp_cmd)
            self.assertIn("high", acp_cmd)
            self.assertIn("--temperature", acp_cmd)
            self.assertIn("0.2", acp_cmd)

            acpx_cfg = build_acpx_config(acp_cmd)
            self.assertEqual(acpx_cfg["agents"]["target"]["command"], "/installed-agent/bin/aa")
            self.assertIn("acp", acpx_cfg["agents"]["target"]["args"])

            # Target and simulated-user configure() must write to completely separate homes
            env = _FakeEnvironment()
            asyncio.run(target_agent.configure(env))
            asyncio.run(user_agent.configure(env))
            self.assertIn("/installed-agent/ashe-agent-home/api-key", env.uploads)
            self.assertIn("/installed-agent/ashe-agent-home-user-agent/api-key", env.uploads)
            self.assertIn("/installed-agent/ashe-agent-home/config.template.json", env.uploads)
            self.assertIn("/installed-agent/ashe-agent-home-user-agent/config.template.json", env.uploads)

            # acp_install / acp_teardown emit syntactically valid shell scripts for detached relay lifecycle
            asyncio.run(target_agent.acp_install(env))
            install_cmd = env.commands[-1]["command"]
            self.assertIn("nohup python3", install_cmd)
            self.assertIn("/installed-agent/ashe-agent-home/relay.pid", install_cmd)
            asyncio.run(target_agent.acp_teardown(env))
            teardown_cmd = env.commands[-1]["command"]
            self.assertIn("/installed-agent/ashe-agent-home/relay.pid", teardown_cmd)
            for script in (install_cmd, teardown_cmd):
                syntax = subprocess.run(["bash", "-n"], input=script, text=True, capture_output=True, check=False)
                self.assertEqual(syntax.returncode, 0, f"invalid ACP shell syntax: {syntax.stderr}")

            # resume() passes --session "$ashe_resume_sid" read from last-session-id
            asyncio.run(target_agent.resume("Continue fixing", env, AgentContext()))
            resume_cmd = env.commands[-1]["command"]
            self.assertIn('--session "$ashe_resume_sid"', resume_cmd)
            self.assertIn("/installed-agent/ashe-agent-home/last-session-id", resume_cmd)
            syntax = subprocess.run(["bash", "-n"], input=resume_cmd, text=True, capture_output=True, check=False)
            self.assertEqual(syntax.returncode, 0, f"invalid resume shell syntax: {syntax.stderr}")

            # CancelledError (timeout) triggers bounded SIGTERM flush of aa.pid before re-raising
            class _CancellingEnv(_FakeEnvironment):
                def __init__(self) -> None:
                    super().__init__()
                    self.cancelled_once = False

                async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None) -> ExecResult:
                    self.commands.append({"command": command, "cwd": cwd, "env": env, "user": user})
                    if not self.cancelled_once and "exec --local --stdin" in command:
                        self.cancelled_once = True
                        raise asyncio.CancelledError()
                    return ExecResult(stdout="", stderr="", return_code=0)

            cancel_env = _CancellingEnv()
            with self.assertRaises(asyncio.CancelledError):
                asyncio.run(target_agent.run("Slow task", cancel_env, AgentContext()))
            self.assertEqual(len(cancel_env.commands), 2)
            flush_cmd = cancel_env.commands[-1]["command"]
            self.assertIn('kill -TERM "$aa_pid"', flush_cmd)
            self.assertIn("/installed-agent/ashe-agent-home/aa.pid", flush_cmd)
            self.assertIn("/installed-agent/ashe-agent-home/last-session-id", flush_cmd)
            syntax = subprocess.run(["bash", "-n"], input=flush_cmd, text=True, capture_output=True, check=False)
            self.assertEqual(syntax.returncode, 0, f"invalid flush shell syntax: {syntax.stderr}")

            # runner.py forwards --bridge acp, --user-agent, persona/prompt overrides, and auto --uk defaults
            persona_file = root / "persona.md"
            persona_file.write_text("Ask for clarifications.\n", encoding="utf-8")
            bridge_prompt = root / "bridge.txt"
            bridge_prompt.write_text("Use acpx prompt.\n", encoding="utf-8")
            parsed = parse_runner_args([
                "-p",
                "/tmp/tasks",
                "-m",
                "openai/target-model",
                "--upstream",
                "http://127.0.0.1:8080/v1",
                "--api-key-file",
                str(token_file),
                "--bin-dir",
                str(bin_dir),
                "--context-limit",
                "262144",
                "--max-window",
                "256000",
                "--efforts",
                "low,high,max",
                "--bridge",
                "acp",
                "--bridge-prompt-path",
                str(bridge_prompt),
                "--bk",
                "acpx_config_path=/tmp/acpx.json",
                "--user-agent",
                "ashe_agent_harbor:AsheAgent",
                "--user-model",
                "openai/user-model",
                "--user-persona-path",
                str(persona_file),
                "--uk",
                "max_checkpoint_window_size=260000",
            ])
            cmd = build_harbor_command(
                parsed,
                harbor_bin="/usr/bin/harbor",
                socket_dir=root / "llm",
                token_file=token_file,
            )
            self.assertIn("--bridge", cmd)
            self.assertIn("acp", cmd)
            self.assertIn("--bridge-prompt-path", cmd)
            self.assertIn(str(bridge_prompt), cmd)
            self.assertIn("--bk", cmd)
            self.assertIn("acpx_config_path=/tmp/acpx.json", cmd)
            self.assertIn("--user-agent", cmd)
            self.assertIn("ashe_agent_harbor:AsheAgent", cmd)
            self.assertIn("--user-model", cmd)
            self.assertIn("openai/user-model", cmd)
            self.assertIn("--user-persona-path", cmd)
            self.assertIn(str(persona_file), cmd)
            self.assertIn("llm_socket=/run/ashe-llm/llm.sock", cmd)
            # Explicit --uk overrides the inherited target max_checkpoint_window_size
            uk_values = [cmd[i + 1] for i in range(len(cmd) - 1) if cmd[i] == "--uk"]
            self.assertIn("max_checkpoint_window_size=260000", uk_values)
            self.assertNotIn("max_checkpoint_window_size=256000", uk_values)
            self.assertIn(f"bin_dir={bin_dir}", uk_values)
            self.assertIn("context_limit=262144", uk_values)
            self.assertIn("reasoning_efforts=low,high,max", uk_values)


if __name__ == "__main__":
    unittest.main()
