#!/usr/bin/env bash
set -euo pipefail

# Idempotent, non-interactive Linux cloud environment bootstrap for Keyleaf.
# Invoked automatically by `.agents/environment.json` at repository root.
# Versions align with `.github/workflows/ci.yml`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

BUN_VERSION="${BUN_VERSION:-1.3.14}"
OPUS_TAG="${OPUS_TAG:-v1.5.2}"
DEFAULT_OPUS_DIR="$HOME/.local/src/opus"
OPUS_DIR="${OPUS_SOURCE_DIR:-$DEFAULT_OPUS_DIR}"
ANDROID_SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/opt/android-sdk}}"
ANDROID_NDK_VERSION="27.0.12077973"
ANDROID_CMAKE_VERSION="3.22.1"
ANDROID_BUILD_TOOLS_VERSION="36.0.0"
ANDROID_PLATFORM_VERSION="android-36"

SUDO=""
if [[ "$(id -u)" -ne 0 ]] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

ensure_bashrc_line() {
  local line="$1"
  grep -qxF "$line" "$HOME/.bashrc" || printf '%s\n' "$line" >> "$HOME/.bashrc"
}

echo "=== Keyleaf Cloud Environment Setup ==="

# 1. Prepare ~/.bashrc so non-interactive shells inherit persisted exports.
touch "$HOME/.bashrc"
sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true

# 2. Install required OS packages when missing (ffmpeg/ffprobe, curl, unzip).
MISSING_APT=()
command -v curl >/dev/null 2>&1 || MISSING_APT+=(curl)
command -v unzip >/dev/null 2>&1 || MISSING_APT+=(unzip)
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  MISSING_APT+=(ffmpeg)
fi

if [[ "${#MISSING_APT[@]}" -gt 0 ]]; then
  if command -v apt-get >/dev/null 2>&1; then
    echo "[setup] Installing system packages: ${MISSING_APT[*]}"
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${MISSING_APT[@]}"
  else
    echo "[warn] apt-get not available; missing packages: ${MISSING_APT[*]}" >&2
  fi
else
  echo "[ok] System packages present (curl, unzip, ffmpeg, ffprobe)"
fi

# 3. Install pinned Bun version (with bunx symlink) into $HOME/.bun/bin.
BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
BUN_BIN="$BUN_INSTALL/bin/bun"
CURRENT_BUN_VERSION=""
if [[ -x "$BUN_BIN" ]]; then
  CURRENT_BUN_VERSION="$("$BUN_BIN" --version 2>/dev/null || true)"
fi

if [[ "$CURRENT_BUN_VERSION" != "$BUN_VERSION" ]]; then
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64)
      if grep -q avx2 /proc/cpuinfo 2>/dev/null; then
        BUN_ASSET="bun-linux-x64.zip"
      else
        BUN_ASSET="bun-linux-x64-baseline.zip"
      fi
      ;;
    aarch64|arm64)
      BUN_ASSET="bun-linux-aarch64.zip"
      ;;
    *)
      echo "[error] Unsupported CPU architecture for Bun: $ARCH" >&2
      exit 1
      ;;
  esac

  echo "[setup] Installing Bun v${BUN_VERSION} (${BUN_ASSET}) into ${BUN_INSTALL}/bin"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 \
    "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_ASSET}" \
    -o "$TMP_DIR/bun.zip"
  unzip -qo "$TMP_DIR/bun.zip" -d "$TMP_DIR"
  mkdir -p "$BUN_INSTALL/bin"
  install -m 755 "$TMP_DIR"/*/bun "$BUN_BIN"
  rm -rf "$TMP_DIR"
  trap - EXIT
fi
ln -sfn "$BUN_BIN" "$BUN_INSTALL/bin/bunx"

export BUN_INSTALL
export PATH="$BUN_INSTALL/bin:$PATH"
if [[ "$BUN_INSTALL" = "$HOME/.bun" ]]; then
  ensure_bashrc_line 'export BUN_INSTALL="$HOME/.bun"'
  ensure_bashrc_line 'export PATH="$HOME/.bun/bin:$PATH"'
else
  ensure_bashrc_line "export BUN_INSTALL=\"$BUN_INSTALL\""
  ensure_bashrc_line "export PATH=\"$BUN_INSTALL/bin:\$PATH\""
fi
echo "[ok] Bun $("$BUN_BIN" --version) and bunx ready"

# 4. Install workspace JS/TS dependencies from frozen lockfiles.
echo "[setup] Syncing web-canvas and tests/e2e dependencies..."
bun install --cwd "$REPO_ROOT/web-canvas" --frozen-lockfile
bun install --cwd "$REPO_ROOT/tests/e2e" --frozen-lockfile

# 5. Ensure Playwright Chromium & WebKit revisions matching web-canvas are installed.
PW_BIN="$REPO_ROOT/web-canvas/node_modules/.bin/playwright"
PW_BROWSERS_JSON="$REPO_ROOT/web-canvas/node_modules/playwright-core/browsers.json"
PW_DIR="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"

playwright_missing_marker() {
  local pw_dir="$1"
  local browsers_json="$2"
  local marker="$3"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [pwDir, browsersJson, markerName] = process.argv.slice(1);
    const { browsers } = JSON.parse(fs.readFileSync(browsersJson, "utf8"));
    const wanted = new Map([
      ["chromium", "chromium"],
      ["chromium-headless-shell", "chromium_headless_shell"],
      ["webkit", "webkit"],
      ["ffmpeg", "ffmpeg"],
    ]);
    const missing = [];
    for (const b of browsers) {
      const prefix = wanted.get(b.name);
      if (!prefix) continue;
      const target = path.join(pwDir, `${prefix}-${b.revision}`, markerName);
      if (!fs.existsSync(target)) missing.push(`${b.name}:${b.revision}`);
    }
    process.stdout.write(missing.join(" "));
  ' "$pw_dir" "$browsers_json" "$marker"
}

if [[ -x "$PW_BIN" && -f "$PW_BROWSERS_JSON" ]]; then
  PW_MISSING_BROWSERS="$(playwright_missing_marker "$PW_DIR" "$PW_BROWSERS_JSON" "INSTALLATION_COMPLETE")"
  if [[ -n "$PW_MISSING_BROWSERS" ]]; then
    echo "[setup] Installing Playwright browsers ($PW_MISSING_BROWSERS) into $PW_DIR"
    "$PW_BIN" install chromium webkit
  else
    echo "[ok] Playwright Chromium and WebKit already installed in $PW_DIR"
  fi

  PW_MISSING_DEPS="$(playwright_missing_marker "$PW_DIR" "$PW_BROWSERS_JSON" "DEPENDENCIES_VALIDATED")"
  if [[ -n "$PW_MISSING_DEPS" ]] && command -v apt-get >/dev/null 2>&1; then
    echo "[setup] Installing Playwright OS dependencies ($PW_MISSING_DEPS)"
    env DEBIAN_FRONTEND=noninteractive "$PW_BIN" install-deps chromium webkit
  fi
fi

# 6. Install pinned Android SDK, Build Tools, NDK, and CMake packages if sdkmanager exists.
SDK_MANAGER=""
if [[ -x "$ANDROID_SDK_DIR/cmdline-tools/latest/bin/sdkmanager" ]]; then
  SDK_MANAGER="$ANDROID_SDK_DIR/cmdline-tools/latest/bin/sdkmanager"
elif command -v sdkmanager >/dev/null 2>&1; then
  SDK_MANAGER="$(command -v sdkmanager)"
fi

if [[ -n "$SDK_MANAGER" ]]; then
  export ANDROID_HOME="$ANDROID_SDK_DIR"
  export ANDROID_SDK_ROOT="$ANDROID_SDK_DIR"
  ensure_bashrc_line "export ANDROID_HOME=\"\${ANDROID_HOME:-$ANDROID_SDK_DIR}\""
  ensure_bashrc_line "export ANDROID_SDK_ROOT=\"\${ANDROID_HOME:-$ANDROID_SDK_DIR}\""

  MISSING_SDK=()
  [[ -d "$ANDROID_SDK_DIR/platforms/$ANDROID_PLATFORM_VERSION" ]] || MISSING_SDK+=("platforms;$ANDROID_PLATFORM_VERSION")
  [[ -d "$ANDROID_SDK_DIR/build-tools/$ANDROID_BUILD_TOOLS_VERSION" ]] || MISSING_SDK+=("build-tools;$ANDROID_BUILD_TOOLS_VERSION")
  [[ -d "$ANDROID_SDK_DIR/ndk/$ANDROID_NDK_VERSION" ]] || MISSING_SDK+=("ndk;$ANDROID_NDK_VERSION")
  [[ -d "$ANDROID_SDK_DIR/cmake/$ANDROID_CMAKE_VERSION" ]] || MISSING_SDK+=("cmake;$ANDROID_CMAKE_VERSION")

  if [[ "${#MISSING_SDK[@]}" -gt 0 ]]; then
    echo "[setup] Installing Android SDK packages: ${MISSING_SDK[*]}"
    (yes || true) | "$SDK_MANAGER" --sdk_root="$ANDROID_SDK_DIR" --licenses >/dev/null 2>&1 || true
    "$SDK_MANAGER" --sdk_root="$ANDROID_SDK_DIR" --install "${MISSING_SDK[@]}"
  else
    echo "[ok] Android SDK packages present ($ANDROID_PLATFORM_VERSION, build-tools $ANDROID_BUILD_TOOLS_VERSION, NDK $ANDROID_NDK_VERSION, CMake $ANDROID_CMAKE_VERSION)"
  fi
else
  echo "[opt] Android sdkmanager not found; skipping Android SDK/NDK setup"
fi

# 7. Clone pinned xiph/opus source for offline Android :audio-capture native builds.
NEED_OPUS_CLONE=0
if [[ ! -f "$OPUS_DIR/CMakeLists.txt" ]]; then
  NEED_OPUS_CLONE=1
elif [[ -d "$OPUS_DIR/.git" ]]; then
  CURRENT_OPUS_TAG="$(git -C "$OPUS_DIR" describe --tags --exact-match 2>/dev/null || true)"
  if [[ "$CURRENT_OPUS_TAG" != "$OPUS_TAG" ]]; then
    NEED_OPUS_CLONE=1
  fi
fi

if [[ "$NEED_OPUS_CLONE" -eq 1 ]]; then
  echo "[setup] Cloning xiph/opus ${OPUS_TAG} into ${OPUS_DIR}"
  mkdir -p "$(dirname "$OPUS_DIR")"
  rm -rf "$OPUS_DIR"
  git clone --depth 1 --branch "$OPUS_TAG" https://github.com/xiph/opus.git "$OPUS_DIR"
else
  echo "[ok] xiph/opus ${OPUS_TAG} ready at ${OPUS_DIR}"
fi

export OPUS_SOURCE_DIR="$OPUS_DIR"
if [[ "$OPUS_DIR" = "$DEFAULT_OPUS_DIR" ]]; then
  ensure_bashrc_line 'export OPUS_SOURCE_DIR="$HOME/.local/src/opus"'
else
  ensure_bashrc_line "export OPUS_SOURCE_DIR=\"$OPUS_DIR\""
fi

# 8. Enable full-branch remote fetch for Gitflow (single-branch clones omit origin/develop)
#    and activate shared repository git hooks via scripts/setup-dev.mjs.
if git -C "$REPO_ROOT" remote get-url origin >/dev/null 2>&1; then
  if ! git -C "$REPO_ROOT" config --get-all remote.origin.fetch | grep -qxF '+refs/heads/*:refs/remotes/origin/*'; then
    git -C "$REPO_ROOT" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  fi
  if ! git -C "$REPO_ROOT" rev-parse --verify --quiet refs/remotes/origin/develop >/dev/null; then
    git -C "$REPO_ROOT" fetch origin develop:refs/remotes/origin/develop --quiet || true
  fi
fi

node "$REPO_ROOT/scripts/setup-dev.mjs"
