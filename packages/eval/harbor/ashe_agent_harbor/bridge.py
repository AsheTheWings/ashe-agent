"""Host-side Unix-socket LLM forwarder and in-container TCP relay for offline Harbor trials.

Runs on the host, authenticates container clients with a per-run bearer token,
injects the real upstream API key strictly in host memory from a 0600 file,
allows only ``POST <upstream-prefix>/responses``, and streams SSE responses
without buffering. Containers run with ``network_mode: none`` and mount only
the Unix socket directory.
"""

from __future__ import annotations

import argparse
import hmac
import http.client
import os
import secrets
import signal
import socket
import socketserver
import stat
import sys
import tempfile
import threading
from pathlib import Path
from typing import Sequence
from urllib.parse import urlsplit

DEFAULT_MAX_REQUEST_BYTES = 64 * 1024 * 1024
DEFAULT_UPSTREAM_TIMEOUT_SEC = 600
PLACEHOLDER_BASE_URL = "http://127.0.0.1:1/ashe-relay-placeholder"
_CHUNK_READ_BYTES = 16 * 1024
_HOP_BY_HOP = frozenset({
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
})

# Self-contained stdlib TCP(127.0.0.1:0) <-> Unix socket relay run inside containers
# when `llm_socket` is mounted. Optionally patches a config template atomically (0600)
# with the bound loopback URL, then writes the bound port to `port_file` once ready.
CONTAINER_RELAY_SCRIPT = """import json
import os
import signal
import socket
import sys
import threading


def _pipe(src, dst):
    try:
        while True:
            chunk = src.recv(16384)
            if not chunk:
                break
            dst.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def _handle(client, sock_path):
    upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        upstream.connect(sock_path)
    except OSError:
        client.close()
        upstream.close()
        return
    t1 = threading.Thread(target=_pipe, args=(client, upstream), daemon=True)
    t2 = threading.Thread(target=_pipe, args=(upstream, client), daemon=True)
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    try:
        client.close()
    except OSError:
        pass
    try:
        upstream.close()
    except OSError:
        pass


def _write_patched_config(template_path, config_path, provider_id, port):
    with open(template_path, encoding="utf-8") as fh:
        data = json.load(fh)
    data["providers"][provider_id]["baseURL"] = f"http://127.0.0.1:{port}/v1"
    tmp = config_path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        json.dump(data, out, indent=2)
        out.write("\\n")
        out.flush()
        os.fsync(out.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, config_path)


def serve(sock_path, port_file, stop_event=None, template_path=None, config_path=None, provider_id="harbor"):
    stop = stop_event if stop_event is not None else threading.Event()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(64)
    srv.settimeout(0.2)
    port = srv.getsockname()[1]
    if template_path and config_path:
        _write_patched_config(template_path, config_path, provider_id, port)
    tmp = port_file + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(f"{port}\\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, port_file)
    try:
        while not stop.is_set():
            try:
                client, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=_handle, args=(client, sock_path), daemon=True).start()
    finally:
        try:
            srv.close()
        except OSError:
            pass


def main():
    stop = threading.Event()

    def _stop(_sig, _frame):
        stop.set()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    template_path = sys.argv[3] if len(sys.argv) > 3 else None
    config_path = sys.argv[4] if len(sys.argv) > 4 else None
    provider_id = sys.argv[5] if len(sys.argv) > 5 else "harbor"
    serve(sys.argv[1], sys.argv[2], stop, template_path, config_path, provider_id)


if __name__ == "__main__":
    main()
"""

# Perl-base fallback TCP(127.0.0.1:0) <-> Unix socket relay for minimal containers
# without Python 3 (e.g. Debian/Ubuntu images with Essential perl-base only).
CONTAINER_PERL_RELAY_SCRIPT = r"""use strict;
use warnings;
use Fcntl qw(O_WRONLY O_CREAT O_TRUNC);
use IO::Select;
use IO::Socket::INET;
use IO::Socket::UNIX;
use Socket qw(SOCK_STREAM);

my ($sock_path, $port_file, $template_path, $config_path, $placeholder_url) = @ARGV;
die "usage: relay.pl <sock> <port_file> [template config placeholder]\n"
    unless defined $sock_path && defined $port_file;

my $stop = 0;
$SIG{TERM} = sub { $stop = 1 };
$SIG{INT}  = sub { $stop = 1 };
$SIG{CHLD} = 'IGNORE';
$SIG{PIPE} = 'IGNORE';

my $srv = IO::Socket::INET->new(
    LocalAddr => '127.0.0.1',
    LocalPort => 0,
    Proto     => 'tcp',
    Listen    => 64,
    ReuseAddr => 1,
) or die "bind failed: $!\n";

my $port = $srv->sockport();

if (defined $template_path && defined $config_path && $template_path ne '' && $config_path ne '') {
    my $needle = defined $placeholder_url && $placeholder_url ne ''
        ? $placeholder_url
        : 'http://127.0.0.1:1/ashe-relay-placeholder';
    open my $in, '<:raw', $template_path or die "open template failed: $!\n";
    local $/;
    my $data = <$in>;
    close $in;
    my $replacement = "http://127.0.0.1:$port/v1";
    my $count = ($data =~ s/\Q$needle\E/$replacement/g);
    die "placeholder baseURL not found in template\n" unless $count == 1;
    my $tmp = "$config_path.tmp";
    sysopen(my $out, $tmp, O_WRONLY | O_CREAT | O_TRUNC, 0600) or die "open config tmp failed: $!\n";
    binmode($out);
    my $off = 0;
    while ($off < length($data)) {
        my $n = syswrite($out, $data, length($data) - $off, $off);
        die "write config tmp failed: $!\n" unless defined $n;
        $off += $n;
    }
    close $out or die "close config tmp failed: $!\n";
    chmod 0600, $tmp or die "chmod config tmp failed: $!\n";
    rename $tmp, $config_path or die "rename config failed: $!\n";
}

{
    my $ptmp = "$port_file.tmp";
    open my $pfh, '>:raw', $ptmp or die "open port tmp failed: $!\n";
    print $pfh "$port\n" or die "write port tmp failed: $!\n";
    close $pfh or die "close port tmp failed: $!\n";
    rename $ptmp, $port_file or die "rename port file failed: $!\n";
}

sub handle_client {
    my ($client) = @_;
    my $upstream = IO::Socket::UNIX->new(
        Type => SOCK_STREAM,
        Peer => $sock_path,
    );
    if (!$upstream) {
        close $client;
        return;
    }
    binmode($client);
    binmode($upstream);
    my $sel = IO::Select->new($client, $upstream);
    my %peer = ($client => $upstream, $upstream => $client);
    while ($sel->count() > 0) {
        my @ready = $sel->can_read(1.0);
        for my $src (@ready) {
            my $dst = $peer{$src};
            my $buf = '';
            my $n = sysread($src, $buf, 16384);
            if (!defined $n || $n == 0) {
                $sel->remove($src);
                eval { $dst->shutdown(1) };
                next;
            }
            my $off = 0;
            while ($off < $n) {
                my $w = syswrite($dst, $buf, $n - $off, $off);
                if (!defined $w) {
                    $sel->remove($src);
                    $sel->remove($dst);
                    last;
                }
                $off += $w;
            }
        }
    }
    eval { close $client };
    eval { close $upstream };
}

my $accept_sel = IO::Select->new($srv);
while (!$stop) {
    my @ready = $accept_sel->can_read(0.2);
    next unless @ready;
    my $client = $srv->accept();
    next unless defined $client;
    my $pid = fork();
    if (!defined $pid) {
        close $client;
        next;
    }
    if ($pid == 0) {
        close $srv;
        handle_client($client);
        exit 0;
    }
    close $client;
}
close $srv;
"""


class BridgeError(Exception):
    """Refusal or configuration failure; messages never echo secret values."""


def validate_http_url(url: str, *, label: str = "upstream_url") -> str:
    """Validate a credential-free HTTP(S) URL without whitespace or fragments."""
    if not isinstance(url, str) or not url or any(ch.isspace() for ch in url):
        raise BridgeError(f"{label}: must be a non-empty http:// or https:// URL without whitespace")
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.fragment:
        raise BridgeError(f"{label}: must be a valid http:// or https:// URL")
    if parsed.username is not None or parsed.password is not None:
        raise BridgeError(f"{label}: must not embed credentials")
    return url


def read_owner_only_secret(path: Path, *, label: str) -> str:
    """Read a regular non-symlink owner-only (0600) secret file without CR/LF."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        raise BridgeError(f"{label}: file does not exist") from None
    except OSError as exc:
        raise BridgeError(f"{label}: cannot inspect file ({type(exc).__name__})") from None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise BridgeError(f"{label}: must be a regular non-symlink file")
    if info.st_mode & 0o077:
        raise BridgeError(f"{label}: file permissions must be owner-only (0600)")
    try:
        value = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise BridgeError(f"{label}: unreadable file ({type(exc).__name__})") from None
    if not value or any(ch in value for ch in ("\r", "\n")):
        raise BridgeError(f"{label}: must be a single non-empty line without CR/LF")
    return value


def write_owner_only_secret(path: Path, value: str) -> None:
    """Write a secret atomically with mode 0600 using an exclusive temporary file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_http_request(
    rfile,
    wfile=None,
    *,
    max_body_bytes: int,
) -> tuple[str, str, str, dict[str, str], bytes] | None:
    """Parse one HTTP/1.1 request line, headers, and body (Content-Length or chunked)."""
    request_line = rfile.readline(65536)
    if not request_line:
        return None
    if not request_line.endswith(b"\n"):
        raise ValueError("request line too long")
    parts = request_line.decode("latin-1").strip().split(" ")
    if len(parts) != 3:
        raise ValueError("malformed request line")
    method, target, version = parts
    headers: dict[str, str] = {}
    header_count = 0
    while True:
        raw = rfile.readline(65536)
        if not raw or raw in (b"\r\n", b"\n"):
            break
        header_count += 1
        if header_count > 128 or not raw.endswith(b"\n"):
            raise ValueError("too many or oversized headers")
        line = raw.decode("latin-1").rstrip("\r\n")
        if ":" not in line:
            raise ValueError("malformed header")
        name, val = line.split(":", 1)
        key = name.strip().lower()
        val_clean = val.strip()
        if key in headers:
            headers[key] = f"{headers[key]}, {val_clean}"
        else:
            headers[key] = val_clean

    expect_continue = wfile is not None and headers.get("expect", "").lower() == "100-continue"
    transfer_encoding = headers.get("transfer-encoding", "").lower()
    if "chunked" in transfer_encoding:
        if expect_continue:
            wfile.write(b"HTTP/1.1 100 Continue\r\n\r\n")
            wfile.flush()
        chunks = bytearray()
        while True:
            size_line = rfile.readline(4096)
            if not size_line:
                raise ValueError("truncated chunked body")
            size_hex = size_line.decode("latin-1").split(";", 1)[0].strip()
            size = int(size_hex, 16)
            if size < 0 or len(chunks) + size > max_body_bytes:
                raise OverflowError("request body exceeds limit")
            if size == 0:
                while True:
                    trailer = rfile.readline(4096)
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                break
            data = rfile.read(size)
            if len(data) != size:
                raise ValueError("truncated chunk payload")
            chunks.extend(data)
            crlf = rfile.read(2)
            if crlf != b"\r\n":
                raise ValueError("malformed chunk terminator")
        body = bytes(chunks)
    elif "content-length" in headers:
        length = int(headers["content-length"])
        if length < 0 or length > max_body_bytes:
            raise OverflowError("request body exceeds limit")
        if expect_continue and length > 0:
            wfile.write(b"HTTP/1.1 100 Continue\r\n\r\n")
            wfile.flush()
        body = rfile.read(length) if length > 0 else b""
        if len(body) != length:
            raise ValueError("truncated request body")
    else:
        body = b""

    return method, target, version, headers, body


def _send_simple_response(wfile, status: int, reason: str, message: str) -> None:
    payload = (message + "\n").encode("utf-8")
    head = (
        f"HTTP/1.1 {status} {reason}\r\n"
        f"Content-Type: text/plain; charset=utf-8\r\n"
        f"Content-Length: {len(payload)}\r\n"
        f"Connection: close\r\n\r\n"
    ).encode("latin-1")
    try:
        wfile.write(head)
        wfile.write(payload)
        wfile.flush()
    except OSError:
        pass


class _BridgeUnixServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        socket_path: Path,
        *,
        upstream_scheme: str,
        upstream_host: str,
        upstream_port: int,
        upstream_base_path: str,
        upstream_api_key: str,
        client_token: str,
        max_request_bytes: int,
        upstream_timeout_sec: int,
    ) -> None:
        self.upstream_scheme = upstream_scheme
        self.upstream_host = upstream_host
        self.upstream_port = upstream_port
        self.upstream_base_path = upstream_base_path.rstrip("/")
        self.upstream_api_key = upstream_api_key
        self.client_token = client_token
        self.max_request_bytes = max_request_bytes
        self.upstream_timeout_sec = upstream_timeout_sec
        self.allowed_path = f"{self.upstream_base_path}/responses" if self.upstream_base_path else "/responses"
        super().__init__(str(socket_path), _BridgeHandler)


class _BridgeHandler(socketserver.StreamRequestHandler):
    server: _BridgeUnixServer  # type: ignore[assignment]

    def handle(self) -> None:
        try:
            parsed = _read_http_request(self.rfile, self.wfile, max_body_bytes=self.server.max_request_bytes)
        except OverflowError:
            _send_simple_response(self.wfile, 413, "Payload Too Large", "request body exceeds bridge limit")
            return
        except (ValueError, OSError):
            _send_simple_response(self.wfile, 400, "Bad Request", "malformed HTTP request")
            return
        if parsed is None:
            return

        method, target, _version, headers, body = parsed
        auth = headers.get("authorization", "")
        expected = f"Bearer {self.server.client_token}"
        if not hmac.compare_digest(auth, expected):
            _send_simple_response(self.wfile, 401, "Unauthorized", "missing or invalid bridge bearer token")
            return

        req_path = urlsplit(target).path
        allowed_paths = {self.server.allowed_path, "/v1/responses"}
        if method != "POST" or req_path not in allowed_paths:
            _send_simple_response(self.wfile, 403, "Forbidden", "bridge permits only POST /v1/responses")
            return

        forward_headers: dict[str, str] = {}
        for name, val in headers.items():
            if name in _HOP_BY_HOP or name in ("host", "authorization", "content-length", "accept-encoding", "expect"):
                continue
            forward_headers[name] = val
        forward_headers["Authorization"] = f"Bearer {self.server.upstream_api_key}"
        forward_headers["Accept-Encoding"] = "identity"
        forward_headers["Connection"] = "close"

        conn: http.client.HTTPConnection
        if self.server.upstream_scheme == "https":
            conn = http.client.HTTPSConnection(
                self.server.upstream_host,
                self.server.upstream_port,
                timeout=self.server.upstream_timeout_sec,
            )
        else:
            conn = http.client.HTTPConnection(
                self.server.upstream_host,
                self.server.upstream_port,
                timeout=self.server.upstream_timeout_sec,
            )

        headers_sent = False
        try:
            conn.request("POST", self.server.allowed_path, body=body, headers=forward_headers)
            resp = conn.getresponse()
            header_lines = [f"HTTP/1.1 {resp.status} {resp.reason}"]
            content_length: str | None = None
            for h_name, h_val in resp.getheaders():
                lower = h_name.lower()
                if lower in _HOP_BY_HOP:
                    continue
                if lower == "content-length":
                    content_length = h_val
                    continue
                header_lines.append(f"{h_name}: {h_val}")
            use_chunked = content_length is None
            if use_chunked:
                header_lines.append("Transfer-Encoding: chunked")
            else:
                header_lines.append(f"Content-Length: {content_length}")
            header_lines.append("Connection: close")
            self.wfile.write(("\r\n".join(header_lines) + "\r\n\r\n").encode("latin-1"))
            self.wfile.flush()
            headers_sent = True

            while True:
                chunk = resp.read1(_CHUNK_READ_BYTES)
                if not chunk:
                    break
                if use_chunked:
                    self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii"))
                    self.wfile.write(chunk)
                    self.wfile.write(b"\r\n")
                else:
                    self.wfile.write(chunk)
                self.wfile.flush()

            if use_chunked:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
        except (OSError, http.client.HTTPException) as exc:
            if not headers_sent:
                _send_simple_response(
                    self.wfile,
                    502,
                    "Bad Gateway",
                    f"upstream request failed ({type(exc).__name__})",
                )
        finally:
            try:
                conn.close()
            except OSError:
                pass


class UnixLlmBridge:
    """Context-managed Unix-socket LLM forwarder for offline container trials."""

    def __init__(
        self,
        *,
        socket_path: Path,
        upstream_url: str,
        upstream_api_key: str,
        client_token: str | None = None,
        socket_mode: int = 0o666,
        max_request_bytes: int = DEFAULT_MAX_REQUEST_BYTES,
        upstream_timeout_sec: int = DEFAULT_UPSTREAM_TIMEOUT_SEC,
    ) -> None:
        validated = validate_http_url(upstream_url, label="upstream_url")
        parsed = urlsplit(validated)
        if not upstream_api_key or any(ch in upstream_api_key for ch in ("\r", "\n")):
            raise BridgeError("upstream_api_key must be a non-empty single-line token")
        self.socket_path = Path(socket_path)
        self.upstream_scheme = parsed.scheme
        self.upstream_host = parsed.hostname or ""
        self.upstream_port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self.upstream_base_path = parsed.path.rstrip("/") or "/v1"
        self.upstream_api_key = upstream_api_key
        self.client_token = client_token if client_token is not None else secrets.token_urlsafe(24)
        if not self.client_token or any(ch in self.client_token for ch in ("\r", "\n")):
            raise BridgeError("client_token must be a non-empty single-line token")
        if not isinstance(socket_mode, int) or isinstance(socket_mode, bool) or socket_mode < 0 or socket_mode > 0o777:
            raise BridgeError("socket_mode must be an octal permission mode between 0000 and 0777")
        if not isinstance(upstream_timeout_sec, int) or isinstance(upstream_timeout_sec, bool) or upstream_timeout_sec < 1:
            raise BridgeError("upstream_timeout_sec must be a positive integer")
        self.socket_mode = socket_mode
        self.max_request_bytes = max_request_bytes
        self.upstream_timeout_sec = upstream_timeout_sec
        self._server: _BridgeUnixServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self.socket_path.parent.mkdir(parents=True, exist_ok=True)
        if self.socket_path.is_symlink() or self.socket_path.exists():
            if self.socket_path.is_symlink() or not self.socket_path.is_socket():
                raise BridgeError("socket_path already exists and is not a Unix socket")
            self.socket_path.unlink()
        server = _BridgeUnixServer(
            self.socket_path,
            upstream_scheme=self.upstream_scheme,
            upstream_host=self.upstream_host,
            upstream_port=self.upstream_port,
            upstream_base_path=self.upstream_base_path,
            upstream_api_key=self.upstream_api_key,
            client_token=self.client_token,
            max_request_bytes=self.max_request_bytes,
            upstream_timeout_sec=self.upstream_timeout_sec,
        )
        try:
            os.chmod(self.socket_path, self.socket_mode)
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            thread.start()
        except BaseException:
            try:
                server.server_close()
            except OSError:
                pass
            try:
                self.socket_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        self._server = server
        self._thread = thread

    def stop(self) -> None:
        server, thread = self._server, self._thread
        self._server = None
        self._thread = None
        if server is not None:
            server.shutdown()
            server.server_close()
        if thread is not None:
            thread.join(timeout=5)
        try:
            self.socket_path.unlink(missing_ok=True)
        except OSError:
            pass

    def __enter__(self) -> "UnixLlmBridge":
        self.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.stop()


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="ashe-harbor-bridge",
        description="Serve an authenticated Unix-socket POST /v1/responses forwarder for offline Harbor trials.",
    )
    parser.add_argument("--socket", required=True, help="Unix socket path to listen on (mount its directory into Harbor).")
    parser.add_argument("--upstream", required=True, help="Upstream OpenAI Responses base URL (e.g. http://127.0.0.1:8080/v1).")
    parser.add_argument("--api-key-file", required=True, help="Owner-only (0600) file holding the upstream API key.")
    parser.add_argument(
        "--token-file",
        required=True,
        help="Owner-only (0600) file where the ephemeral per-run bridge bearer token is written.",
    )
    parser.add_argument(
        "--socket-mode",
        default="0666",
        help="Octal permissions for the Unix socket file (default 0666 so any container UID can connect with the token).",
    )
    parser.add_argument(
        "--timeout-sec",
        type=int,
        default=DEFAULT_UPSTREAM_TIMEOUT_SEC,
        help="Upstream response timeout in seconds (default 600).",
    )
    args = parser.parse_args(argv)

    try:
        api_key = read_owner_only_secret(Path(args.api_key_file), label="--api-key-file")
        socket_mode = int(args.socket_mode, 8)
        bridge = UnixLlmBridge(
            socket_path=Path(args.socket),
            upstream_url=args.upstream,
            upstream_api_key=api_key,
            socket_mode=socket_mode,
            upstream_timeout_sec=args.timeout_sec,
        )
    except (BridgeError, ValueError, OSError) as exc:
        print(f"ashe-harbor-bridge: {exc}", file=sys.stderr)
        return 1

    stop_event = threading.Event()

    def _on_signal(_sig: int, _frame: object) -> None:
        stop_event.set()

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    try:
        with bridge:
            write_owner_only_secret(Path(args.token_file), bridge.client_token)
            print(f"ashe-harbor-bridge: listening on {bridge.socket_path}", flush=True)
            while not stop_event.wait(0.5):
                pass
    except (BridgeError, OSError) as exc:
        print(f"ashe-harbor-bridge: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
