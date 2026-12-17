#!/bin/sh
# Installs ashe-agent (and aa) on Linux and macOS after verifying SHA-256 against SHA256SUMS.txt.
set -eu

REPO_URL="https://github.com/AsheTheWings/ashe-agent"
VERSION=""
BASE_URL=""
INSTALL_DIR="${HOME}/.local/bin"

usage() {
  cat <<'EOF'
Usage: install.sh [--version <tag>] [--base-url <url>] [--install-dir <dir>]

Options:
  --version <tag>      Release version or tag (e.g. 1.0.0 or v1.0.0). Defaults to latest.
  --base-url <url>     Override download base URL holding archives and SHA256SUMS.txt.
  --install-dir <dir>  Target directory for binaries (default: ~/.local/bin).
  -h, --help           Show this help text.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || { echo "install.sh: --version requires a value" >&2; exit 2; }
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    --base-url)
      [ "$#" -ge 2 ] || { echo "install.sh: --base-url requires a value" >&2; exit 2; }
      BASE_URL="$2"
      shift 2
      ;;
    --base-url=*)
      BASE_URL="${1#*=}"
      shift
      ;;
    --install-dir)
      [ "$#" -ge 2 ] || { echo "install.sh: --install-dir requires a value" >&2; exit 2; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --install-dir=*)
      INSTALL_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Linux)
    case "$ARCH" in
      x86_64|amd64) TARGET="linux-x64" ;;
      aarch64|arm64) TARGET="linux-arm64" ;;
      *) echo "install.sh: unsupported Linux architecture: $ARCH" >&2; exit 1 ;;
    esac
    ;;
  Darwin)
    case "$ARCH" in
      arm64|aarch64) TARGET="darwin-arm64" ;;
      x86_64|amd64) TARGET="darwin-x64" ;;
      *) echo "install.sh: unsupported macOS architecture: $ARCH" >&2; exit 1 ;;
    esac
    ;;
  *)
    echo "install.sh: unsupported operating system: $OS (use install.ps1 on Windows)" >&2
    exit 1
    ;;
esac

if [ -z "$BASE_URL" ]; then
  if [ -n "$VERSION" ]; then
    case "$VERSION" in
      v*) TAG="$VERSION" ;;
      *) TAG="v$VERSION" ;;
    esac
    case "$TAG" in
      *[!A-Za-z0-9._+-]*)
        echo "install.sh: invalid version tag: $TAG" >&2
        exit 2
        ;;
    esac
    BASE_URL="${REPO_URL}/releases/download/${TAG}"
  else
    BASE_URL="${REPO_URL}/releases/latest/download"
  fi
else
  BASE_URL="${BASE_URL%/}"
fi

ARCHIVE="ashe-agent-${TARGET}.tar.gz"

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    echo "install.sh: requires curl or wget" >&2
    exit 1
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    echo "install.sh: requires sha256sum or shasum" >&2
    exit 1
  fi
}

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ashe-agent-install.XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

ARCHIVE_PATH="${WORK_DIR}/${ARCHIVE}"
SUMS_PATH="${WORK_DIR}/SHA256SUMS.txt"

echo "Downloading ${ARCHIVE}..."
download "${BASE_URL}/SHA256SUMS.txt" "$SUMS_PATH"
download "${BASE_URL}/${ARCHIVE}" "$ARCHIVE_PATH"

EXPECTED_SHA="$(awk -v target="$ARCHIVE" '
  {
    file = $2
    sub(/^\*/, "", file)
    if (file == target) {
      print tolower($1)
      exit
    }
  }
' "$SUMS_PATH")"

case "$EXPECTED_SHA" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
    ;;
  *)
    echo "install.sh: SHA256SUMS.txt does not contain a valid SHA-256 entry for ${ARCHIVE}" >&2
    exit 1
    ;;
esac

ACTUAL_SHA="$(sha256_file "$ARCHIVE_PATH")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "install.sh: SHA-256 mismatch for ${ARCHIVE}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}" >&2
  exit 1
fi

EXTRACT_DIR="${WORK_DIR}/extract"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR"

if [ ! -f "${EXTRACT_DIR}/bin/ashe-agent" ]; then
  echo "install.sh: archive ${ARCHIVE} is missing bin/ashe-agent" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
install_bin() {
  src="$1"
  name="$2"
  tmp_dest="${INSTALL_DIR}/.${name}.tmp.$$"
  cp "$src" "$tmp_dest"
  chmod 0755 "$tmp_dest"
  mv "$tmp_dest" "${INSTALL_DIR}/${name}"
}

install_bin "${EXTRACT_DIR}/bin/ashe-agent" "ashe-agent"
if [ -f "${EXTRACT_DIR}/bin/aa" ]; then
  install_bin "${EXTRACT_DIR}/bin/aa" "aa"
fi

echo "Installed ashe-agent to ${INSTALL_DIR}/ashe-agent"
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo "Add ${INSTALL_DIR} to your PATH:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
echo ""
echo "Next steps:"
echo "  ashe-agent up"
echo "  ashe-agent connect <hub-url>"
