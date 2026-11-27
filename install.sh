#!/usr/bin/env bash
set -euo pipefail

# Default GitHub repository used when piped via `curl ... | bash` outside a local checkout.
DEFAULT_REPO="${DSH_TASK_MCP_REPO:-qincaizheng/subdsh}"
DEFAULT_REF="${DSH_TASK_MCP_REF:-main}"

REPO="$DEFAULT_REPO"
REF="$DEFAULT_REF"
FORWARD_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || { echo "[install] Missing value for --repo" >&2; exit 1; }
      REPO="$2"
      shift 2
      ;;
    --repo=*)
      REPO="${1#--repo=}"
      shift
      ;;
    --ref)
      [[ $# -ge 2 ]] || { echo "[install] Missing value for --ref" >&2; exit 1; }
      REF="$2"
      shift 2
      ;;
    --ref=*)
      REF="${1#--ref=}"
      shift
      ;;
    *)
      FORWARD_ARGS+=("$1")
      shift
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[install] Node.js >= 24 is required, but 'node' was not found in PATH." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "[install] 'npm' was not found in PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [[ -z "$NODE_MAJOR" || "$NODE_MAJOR" -lt 24 ]]; then
  echo "[install] Node.js >= 24 is required (found $(node -v))." >&2
  exit 1
fi

find_local_repo() {
  local script_path="${BASH_SOURCE[0]:-}"
  if [[ -n "$script_path" && -f "$script_path" ]]; then
    local script_dir
    script_dir="$(cd "$(dirname "$script_path")" && pwd)"
    if [[ -f "$script_dir/scripts/install.mjs" && -f "$script_dir/package.json" ]]; then
      printf '%s\n' "$script_dir"
      return 0
    fi
  fi
  if [[ -f "$PWD/scripts/install.mjs" && -f "$PWD/package.json" ]] && grep -q '"@qdd/dsh-task-mcp"' "$PWD/package.json" 2>/dev/null; then
    printf '%s\n' "$PWD"
    return 0
  fi
  return 1
}

if LOCAL_REPO="$(find_local_repo)"; then
  exec node "$LOCAL_REPO/scripts/install.mjs" ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"}
fi

if [[ -z "$REPO" || "$REPO" == "OWNER/REPO" ]]; then
  echo "[install] Remote install requires DSH_TASK_MCP_REPO=<owner>/<repo> (or --repo <owner>/<repo>)." >&2
  echo "[install] Example: curl -fsSL https://raw.githubusercontent.com/qincaizheng/subdsh/main/install.sh | bash" >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "[install] 'curl' is required for remote installation." >&2
  exit 1
fi

if ! command -v tar >/dev/null 2>&1; then
  echo "[install] 'tar' is required for remote installation." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

TARBALL_URL="https://github.com/${REPO}/archive/${REF}.tar.gz"
echo "[install] Downloading ${REPO}@${REF}..."
curl -fsSL "$TARBALL_URL" | tar -xz -C "$TMP_DIR"

SRC_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
if [[ -z "$SRC_DIR" || ! -f "$SRC_DIR/scripts/install.mjs" ]]; then
  echo "[install] Downloaded archive does not contain scripts/install.mjs." >&2
  exit 1
fi

node "$SRC_DIR/scripts/install.mjs" ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"}
