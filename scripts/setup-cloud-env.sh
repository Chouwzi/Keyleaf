#!/usr/bin/env bash
set -euo pipefail

# Idempotent, non-interactive Linux cloud environment bootstrap for Keyleaf.
# Invoked automatically by `.agents/environment.json` at repository root.
# Versions align with `.github/workflows/ci.yml` and `android-app/`.
#
# Trust note: this script runs as the workspace user in a developer/agent VM
# and trusts the caller's PATH and repository `node_modules` (do not expose
# this script as a restricted NOPASSWD sudo target to untrusted users).

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "[error] scripts/setup-cloud-env.sh supports Linux only (detected: $(uname -s))." >&2
  exit 1
fi

: "${HOME:?HOME environment variable must be set}"

for required_cmd in node git realpath readlink; do
  if ! command -v "$required_cmd" >/dev/null 2>&1; then
    echo "[error] Required command not found on PATH: $required_cmd" >&2
    exit 1
  fi
done

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." >/dev/null && pwd)"

DEFAULT_BUN_VERSION="1.3.14"
BUN_VERSION="${BUN_VERSION:-$DEFAULT_BUN_VERSION}"
DEFAULT_OPUS_VERSION="1.5.2"
OPUS_VERSION="${OPUS_VERSION:-$DEFAULT_OPUS_VERSION}"
DEFAULT_OPUS_SHA256="65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1"
DEFAULT_OPUS_DIR="$(realpath -m -- "$HOME/.local/src")/opus"
OPUS_SOURCE_WAS_SET=0
if [[ -n "${OPUS_SOURCE_DIR:-}" ]]; then
  OPUS_SOURCE_WAS_SET=1
fi
OPUS_DIR="${OPUS_SOURCE_DIR:-$DEFAULT_OPUS_DIR}"

ANDROID_NDK_VERSION="27.0.12077973"
ANDROID_CMAKE_VERSION="3.22.1"
ANDROID_BUILD_TOOLS_VERSION="36.0.0"
ANDROID_PLATFORM_VERSION="android-36"

SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
SHA256_RE='^[0-9a-f]{64}$'

if [[ ! "$BUN_VERSION" =~ $SEMVER_RE ]]; then
  echo "[error] Invalid BUN_VERSION (expected SemVer): $BUN_VERSION" >&2
  exit 1
fi
if [[ ! "$OPUS_VERSION" =~ $SEMVER_RE ]]; then
  echo "[error] Invalid OPUS_VERSION (expected SemVer): $OPUS_VERSION" >&2
  exit 1
fi

CLEANUP_PATHS=()
cleanup() {
  local p
  for p in "${CLEANUP_PATHS[@]}"; do
    if [[ -n "$p" && "$p" != "/" && ( -e "$p" || -L "$p" ) ]]; then
      rm -rf -- "$p" || true
    fi
  done
}
trap cleanup EXIT

register_cleanup() {
  CLEANUP_PATHS+=("$1")
}

unregister_cleanup() {
  local target="$1"
  local remaining=()
  local p
  for p in "${CLEANUP_PATHS[@]}"; do
    if [[ "$p" != "$target" ]]; then
      remaining+=("$p")
    fi
  done
  CLEANUP_PATHS=("${remaining[@]}")
}

SUDO_CMD=()
if [[ "$(id -u)" -ne 0 ]] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  SUDO_CMD=(sudo -n --)
fi

run_privileged() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  elif [[ "${#SUDO_CMD[@]}" -gt 0 ]]; then
    "${SUDO_CMD[@]}" "$@"
  else
    echo "[error] Root or passwordless sudo (NOPASSWD) is required to run: $*" >&2
    exit 1
  fi
}

is_root_owned() {
  local path_to_check="$1"
  local uid
  uid="$(stat -L -c '%u' -- "$path_to_check" 2>/dev/null || true)"
  [[ "$uid" == "0" ]]
}

reject_control_newlines() {
  local label="$1"
  local value="$2"
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
    echo "[error] $label must not contain newline characters." >&2
    exit 1
  fi
}

format_export_line() {
  local var_name="$1"
  local value="$2"
  local default_value="$3"
  local default_literal="$4"
  reject_control_newlines "$var_name" "$value"
  if [[ -n "$default_literal" && "$value" == "$default_value" ]]; then
    printf 'export %s=%s' "$var_name" "$default_literal"
  else
    local escaped
    escaped="$(printf '%q' "$value")"
    printf 'export %s=%s' "$var_name" "$escaped"
  fi
}

update_bashrc_block() {
  local block_content="$1"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [rcPath, block] = process.argv.slice(1);
    const startMarker = "# >>> keyleaf cloud env >>>";
    const endMarker = "# <<< keyleaf cloud env <<<";

    let targetPath = rcPath;
    let isDanglingSymlink = false;
    try {
      const lst = fs.lstatSync(rcPath);
      if (lst.isSymbolicLink()) {
        try {
          targetPath = fs.realpathSync(rcPath);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
          isDanglingSymlink = true;
          targetPath = path.resolve(path.dirname(rcPath), fs.readlinkSync(rcPath));
        }
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      fs.mkdirSync(path.dirname(rcPath), { recursive: true });
    }
    if (isDanglingSymlink) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    }

    const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "";
    const rawLines = existing.length > 0 ? existing.split("\n") : [];
    const startIdxs = [];
    const endIdxs = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const normalized = rawLines[i].replace(/\r$/, "");
      if (normalized === startMarker) startIdxs.push(i);
      else if (normalized === endMarker) endIdxs.push(i);
    }

    if (
      startIdxs.length !== endIdxs.length ||
      startIdxs.length > 1 ||
      (startIdxs.length === 1 && endIdxs[0] <= startIdxs[0])
    ) {
      process.stderr.write(
        `[error] Unbalanced or duplicate Keyleaf env markers in ${targetPath}; refusing to corrupt file.\n`,
      );
      process.exit(1);
    }

    let rest = existing;
    if (startIdxs.length === 1) {
      const kept = [...rawLines.slice(0, startIdxs[0]), ...rawLines.slice(endIdxs[0] + 1)];
      rest = kept.join("\n");
    }

    const trimmedRest = rest.replace(/^(?:\r?\n)+/, "");
    const wrapped = `${startMarker}\n${block.trimEnd()}\n${endMarker}\n`;
    let next = trimmedRest ? `${wrapped}\n${trimmedRest}` : wrapped;
    if (!next.endsWith("\n")) next += "\n";
    fs.writeFileSync(targetPath, next, { encoding: "utf8", mode: 0o644 });
  ' "$HOME/.bashrc" "$block_content"
}

resolve_bun_asset() {
  local arch
  arch="$(uname -m)"
  case "$arch" in
    x86_64)
      if grep -q -- avx2 /proc/cpuinfo 2>/dev/null; then
        printf '%s' "bun-linux-x64.zip"
      else
        printf '%s' "bun-linux-x64-baseline.zip"
      fi
      ;;
    aarch64|arm64)
      printf '%s' "bun-linux-aarch64.zip"
      ;;
    *)
      echo "[error] Unsupported CPU architecture for Bun: $arch" >&2
      exit 1
      ;;
  esac
}

resolve_bun_sha256() {
  local version="$1"
  local asset="$2"
  if [[ -n "${BUN_SHA256:-}" ]]; then
    if [[ ! "$BUN_SHA256" =~ $SHA256_RE ]]; then
      echo "[error] Invalid BUN_SHA256 (expected 64 lowercase hex chars)." >&2
      exit 1
    fi
    printf '%s' "$BUN_SHA256"
    return 0
  fi

  if [[ "$version" == "$DEFAULT_BUN_VERSION" ]]; then
    case "$asset" in
      bun-linux-x64.zip)
        printf '%s' "951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f"
        return 0
        ;;
      bun-linux-x64-baseline.zip)
        printf '%s' "a063908ae08b7852ca10939bbdc6ceed3ddabce8fb9402dce83d65d73b36e6c7"
        return 0
        ;;
      bun-linux-aarch64.zip)
        printf '%s' "a27ffb63a8310375836e0d6f668ae17fa8d8d18b88c37c821c65331973a19a3b"
        return 0
        ;;
      *)
        echo "[error] No pinned SHA-256 for Bun asset: $asset" >&2
        exit 1
        ;;
    esac
  fi

  echo "[error] BUN_SHA256 must be provided when overriding BUN_VERSION (${version})." >&2
  exit 1
}

playwright_missing_marker() {
  local pw_dir="$1"
  local browsers_json="$2"
  local marker="$3"
  local include_ffmpeg="${4:-1}"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [pwDir, browsersJson, markerName, includeFfmpeg] = process.argv.slice(1);
    const { browsers } = JSON.parse(fs.readFileSync(browsersJson, "utf8"));
    const wanted = new Map([
      ["chromium", "chromium"],
      ["chromium-headless-shell", "chromium_headless_shell"],
      ["webkit", "webkit"],
    ]);
    if (includeFfmpeg === "1") {
      wanted.set("ffmpeg", "ffmpeg");
    }
    const missing = [];
    for (const b of browsers) {
      const prefix = wanted.get(b.name);
      if (!prefix) continue;
      const target = path.join(pwDir, `${prefix}-${b.revision}`, markerName);
      if (!fs.existsSync(target)) missing.push(`${b.name}:${b.revision}`);
    }
    process.stdout.write(missing.join(" "));
  ' "$pw_dir" "$browsers_json" "$marker" "$include_ffmpeg"
}

derive_android_sdk_from_bin() {
  local bin_path="$1"
  local resolved
  resolved="$(readlink -f -- "$bin_path" 2>/dev/null || printf '%s' "$bin_path")"
  if [[ "$resolved" == */cmdline-tools/*/bin/sdkmanager ]]; then
    dirname -- "$(dirname -- "$(dirname -- "$(dirname -- "$resolved")")")"
  elif [[ "$resolved" == */tools/bin/sdkmanager ]]; then
    dirname -- "$(dirname -- "$(dirname -- "$resolved")")"
  fi
}

assert_safe_managed_opus_dir() {
  local candidate="$1"
  local resolved_candidate resolved_home resolved_repo resolved_parent
  resolved_candidate="$(realpath -m -- "$candidate" 2>/dev/null || true)"
  resolved_home="$(realpath -m -- "$HOME" 2>/dev/null || true)"
  resolved_repo="$(realpath -m -- "$REPO_ROOT" 2>/dev/null || true)"
  resolved_parent="$(realpath -m -- "$HOME/.local/src" 2>/dev/null || true)"
  if [[ -z "$resolved_candidate" || -z "$resolved_parent" || "$resolved_candidate" == "/" || "$resolved_candidate" == "$resolved_home" || "$resolved_candidate" == "$resolved_repo" ]]; then
    echo "[error] Refusing to manage unsafe Opus directory: ${resolved_candidate:-$candidate}" >&2
    exit 1
  fi
  if [[ "$resolved_candidate" != "$resolved_parent/"* ]]; then
    echo "[error] Refusing to manage Opus directory outside $resolved_parent: $resolved_candidate" >&2
    exit 1
  fi
}

install_managed_opus() {
  local target_dir="$1"
  local version="$2"
  local expected_sha="$3"
  assert_safe_managed_opus_dir "$target_dir"

  local marker_file="$target_dir/.keyleaf-opus-sha256"
  if [[ -f "$target_dir/CMakeLists.txt" && -f "$marker_file" ]] && grep -qxF -- "$expected_sha" "$marker_file"; then
    echo "[ok] xiph/opus v${version} verified at ${target_dir}"
    return 0
  fi

  local parent_dir
  parent_dir="$(dirname -- "$target_dir")"
  mkdir -p -- "$parent_dir"

  local stage_dir
  stage_dir="$(mktemp -d "$parent_dir/.opus-stage.XXXXXX")"
  register_cleanup "$stage_dir"

  local tarball_name="opus-${version}.tar.gz"
  local tarball="$stage_dir/$tarball_name"
  local github_url="https://github.com/xiph/opus/releases/download/v${version}/${tarball_name}"
  local xiph_url="https://downloads.xiph.org/releases/opus/${tarball_name}"

  echo "[setup] Downloading xiph/opus v${version} tarball..."
  if ! curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 "$github_url" -o "$tarball"; then
    curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 "$xiph_url" -o "$tarball"
  fi

  printf '%s  %s\n' "$expected_sha" "$tarball" | sha256sum -c - >/dev/null

  tar -xzf "$tarball" -C "$stage_dir"
  local extracted_dir="$stage_dir/opus-${version}"
  if [[ ! -d "$extracted_dir" || -L "$extracted_dir" || ! -f "$extracted_dir/CMakeLists.txt" || -L "$extracted_dir/CMakeLists.txt" ]]; then
    echo "[error] Extracted Opus archive invalid or missing CMakeLists.txt: $extracted_dir" >&2
    exit 1
  fi
  rm -f -- "$extracted_dir/.keyleaf-opus-sha256"
  printf '%s\n' "$expected_sha" > "$extracted_dir/.keyleaf-opus-sha256"

  local backup_dir="$stage_dir/.previous"
  local had_previous=0
  if [[ -e "$target_dir" || -L "$target_dir" ]]; then
    mv -- "$target_dir" "$backup_dir"
    had_previous=1
  fi

  if ! mv -- "$extracted_dir" "$target_dir"; then
    if [[ "$had_previous" -eq 1 && ( -e "$backup_dir" || -L "$backup_dir" ) ]]; then
      if ! mv -- "$backup_dir" "$target_dir"; then
        unregister_cleanup "$stage_dir"
        echo "[error] Failed to install Opus and rollback failed; previous directory preserved at: $backup_dir" >&2
        exit 1
      fi
    fi
    echo "[error] Failed to install verified Opus source into $target_dir" >&2
    exit 1
  fi

  rm -rf -- "$stage_dir"
  unregister_cleanup "$stage_dir"
  echo "[ok] xiph/opus v${version} installed and SHA-256 verified at ${target_dir}"
}

echo "=== Keyleaf Cloud Environment Setup ==="

# 1. Install required OS packages when missing (curl, unzip, tar, sha256sum, ffmpeg/ffprobe).
MISSING_APT=()
command -v curl >/dev/null 2>&1 || MISSING_APT+=(curl)
command -v unzip >/dev/null 2>&1 || MISSING_APT+=(unzip)
command -v tar >/dev/null 2>&1 || MISSING_APT+=(tar)
command -v sha256sum >/dev/null 2>&1 || MISSING_APT+=(coreutils)
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  MISSING_APT+=(ffmpeg)
fi

if [[ "${#MISSING_APT[@]}" -gt 0 ]]; then
  if command -v apt-get >/dev/null 2>&1; then
    echo "[setup] Installing system packages: ${MISSING_APT[*]}"
    run_privileged env DEBIAN_FRONTEND=noninteractive apt-get update -qq
    run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${MISSING_APT[@]}"
  else
    echo "[warn] apt-get not available; missing packages: ${MISSING_APT[*]}" >&2
  fi
else
  echo "[ok] System packages present (curl, unzip, tar, sha256sum, ffmpeg, ffprobe)"
fi

BASHRC_EXPORTS=()

# 2. Install pinned Bun version (with SHA-256 verification and bunx symlink).
DEFAULT_BUN_INSTALL="$(realpath -m -- "$HOME/.bun")"
BUN_INSTALL="${BUN_INSTALL:-$DEFAULT_BUN_INSTALL}"
reject_control_newlines "BUN_INSTALL" "$BUN_INSTALL"
BUN_INSTALL="$(realpath -m -- "$BUN_INSTALL")"
BUN_BIN="$BUN_INSTALL/bin/bun"
CURRENT_BUN_VERSION=""
if [[ -x "$BUN_BIN" ]]; then
  CURRENT_BUN_VERSION="$("$BUN_BIN" --version 2>/dev/null || true)"
fi

if [[ "$CURRENT_BUN_VERSION" != "$BUN_VERSION" ]]; then
  BUN_ASSET="$(resolve_bun_asset)"
  EXPECTED_BUN_SHA="$(resolve_bun_sha256 "$BUN_VERSION" "$BUN_ASSET")"
  echo "[setup] Installing Bun v${BUN_VERSION} (${BUN_ASSET}) into ${BUN_INSTALL}/bin"
  TMP_BUN_DIR="$(mktemp -d)"
  register_cleanup "$TMP_BUN_DIR"

  curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 \
    "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_ASSET}" \
    -o "$TMP_BUN_DIR/$BUN_ASSET"
  printf '%s  %s\n' "$EXPECTED_BUN_SHA" "$TMP_BUN_DIR/$BUN_ASSET" | sha256sum -c - >/dev/null

  unzip -qo "$TMP_BUN_DIR/$BUN_ASSET" -d "$TMP_BUN_DIR"
  EXTRACTED_BUN_DIR="$TMP_BUN_DIR/${BUN_ASSET%.zip}"
  EXTRACTED_BUN="$EXTRACTED_BUN_DIR/bun"
  if [[ ! -d "$EXTRACTED_BUN_DIR" || -L "$EXTRACTED_BUN_DIR" || ! -f "$EXTRACTED_BUN" || -L "$EXTRACTED_BUN" ]]; then
    echo "[error] Expected regular Bun binary not found in archive: $EXTRACTED_BUN" >&2
    exit 1
  fi
  mkdir -p -- "$BUN_INSTALL/bin"
  install -m 755 -- "$EXTRACTED_BUN" "$BUN_BIN"
  ln -sfn -- "bun" "$BUN_INSTALL/bin/bunx"
  rm -rf -- "$TMP_BUN_DIR"
  unregister_cleanup "$TMP_BUN_DIR"
elif [[ ! -x "$BUN_INSTALL/bin/bunx" ]]; then
  ln -sfn -- "bun" "$BUN_INSTALL/bin/bunx"
fi

export BUN_INSTALL
export PATH="$BUN_INSTALL/bin:$PATH"
BASHRC_EXPORTS+=("$(format_export_line "BUN_INSTALL" "$BUN_INSTALL" "$DEFAULT_BUN_INSTALL" '"$HOME/.bun"')")
BASHRC_EXPORTS+=('export PATH="$BUN_INSTALL/bin:$PATH"')
echo "[ok] Bun $("$BUN_BIN" --version) and bunx ready"

# 3. Install workspace JS/TS dependencies from frozen lockfiles.
echo "[setup] Syncing web-canvas and tests/e2e dependencies..."
bun install --cwd "$REPO_ROOT/web-canvas" --frozen-lockfile
bun install --cwd "$REPO_ROOT/tests/e2e" --frozen-lockfile

# 4. Ensure Playwright OS deps and Chromium & WebKit revisions matching web-canvas are installed.
#    Install OS deps BEFORE `playwright install` (matching `--with-deps`) so Playwright writes
#    user-owned `DEPENDENCIES_VALIDATED` markers and subsequent runs stay idempotent.
PW_BIN="$REPO_ROOT/web-canvas/node_modules/.bin/playwright"
PW_BROWSERS_JSON="$REPO_ROOT/web-canvas/node_modules/playwright-core/browsers.json"
PW_RAW_DIR="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
reject_control_newlines "PLAYWRIGHT_BROWSERS_PATH" "$PW_RAW_DIR"
if [[ "$PW_RAW_DIR" == "0" ]]; then
  PW_DIR="$(realpath -m -- "$REPO_ROOT/web-canvas/node_modules/playwright-core/.local-browsers")"
  PW_ENV_PATH="0"
else
  PW_DIR="$(realpath -m -- "$PW_RAW_DIR")"
  PW_ENV_PATH="$PW_DIR"
fi

if [[ -x "$PW_BIN" && -f "$PW_BROWSERS_JSON" ]]; then
  PW_MISSING_BROWSERS="$(playwright_missing_marker "$PW_DIR" "$PW_BROWSERS_JSON" "INSTALLATION_COMPLETE" "1")"
  PW_MISSING_DEPS="$(playwright_missing_marker "$PW_DIR" "$PW_BROWSERS_JSON" "DEPENDENCIES_VALIDATED" "0")"
  PW_RAN_INSTALL_DEPS=0

  if [[ -n "$PW_MISSING_DEPS" ]] && command -v apt-get >/dev/null 2>&1; then
    NODE_BIN_REAL="$(readlink -f -- "$(command -v node)" 2>/dev/null || true)"
    PW_BIN_REAL="$(readlink -f -- "$PW_BIN" 2>/dev/null || true)"
    PW_NM_REAL="$(readlink -f -- "$REPO_ROOT/web-canvas/node_modules" 2>/dev/null || true)"
    if [[ -z "$NODE_BIN_REAL" || ! -f "$NODE_BIN_REAL" || ! -x "$NODE_BIN_REAL" ]]; then
      echo "[error] Resolved node binary is not an executable regular file: $NODE_BIN_REAL" >&2
      exit 1
    fi
    if [[ -z "$PW_NM_REAL" || "$PW_BIN_REAL" != "$PW_NM_REAL/"* || ! -f "$PW_BIN_REAL" ]]; then
      echo "[error] Refusing to elevate Playwright CLI outside node_modules: $PW_BIN_REAL" >&2
      exit 1
    fi
    echo "[setup] Installing Playwright OS dependencies ($PW_MISSING_DEPS)"
    run_privileged env \
      DEBIAN_FRONTEND=noninteractive \
      "PLAYWRIGHT_BROWSERS_PATH=$PW_ENV_PATH" \
      "$NODE_BIN_REAL" "$PW_BIN_REAL" install-deps chromium webkit
    PW_RAN_INSTALL_DEPS=1
  fi

  if [[ -n "$PW_MISSING_BROWSERS" ]] || [[ "$PW_RAN_INSTALL_DEPS" -eq 1 && ( ! -e "$PW_DIR" || -w "$PW_DIR" ) ]]; then
    echo "[setup] Installing/validating Playwright browsers (${PW_MISSING_BROWSERS:-deps-check}) into $PW_DIR"
    env "PLAYWRIGHT_BROWSERS_PATH=$PW_ENV_PATH" "$PW_BIN" install chromium webkit
  elif [[ "$PW_RAN_INSTALL_DEPS" -eq 1 ]]; then
    echo "[ok] Playwright browsers present in read-only cache $PW_DIR (skipping marker write)"
  else
    echo "[ok] Playwright Chromium and WebKit already installed in $PW_DIR"
  fi
fi

# 5. Install pinned Android SDK, Build Tools, NDK, and CMake packages if sdkmanager exists.
ANDROID_SDK_DIR=""
SDK_MANAGER=""
if [[ -n "${ANDROID_HOME:-}" ]]; then
  ANDROID_SDK_DIR="$ANDROID_HOME"
elif [[ -n "${ANDROID_SDK_ROOT:-}" ]]; then
  ANDROID_SDK_DIR="$ANDROID_SDK_ROOT"
elif command -v sdkmanager >/dev/null 2>&1; then
  SDK_MANAGER="$(command -v sdkmanager)"
  ANDROID_SDK_DIR="$(derive_android_sdk_from_bin "$SDK_MANAGER")"
fi

if [[ -z "$ANDROID_SDK_DIR" ]]; then
  if [[ -d "/opt/android-sdk" ]]; then
    ANDROID_SDK_DIR="/opt/android-sdk"
  elif [[ -d "$HOME/Android/Sdk" ]]; then
    ANDROID_SDK_DIR="$HOME/Android/Sdk"
  fi
fi

if [[ -n "$ANDROID_SDK_DIR" ]]; then
  reject_control_newlines "ANDROID_SDK_DIR" "$ANDROID_SDK_DIR"
  ANDROID_SDK_DIR="$(realpath -m -- "$ANDROID_SDK_DIR")"
fi

if [[ -z "$SDK_MANAGER" && -n "$ANDROID_SDK_DIR" && -x "$ANDROID_SDK_DIR/cmdline-tools/latest/bin/sdkmanager" ]]; then
  SDK_MANAGER="$ANDROID_SDK_DIR/cmdline-tools/latest/bin/sdkmanager"
elif [[ -z "$SDK_MANAGER" ]] && command -v sdkmanager >/dev/null 2>&1; then
  SDK_MANAGER="$(command -v sdkmanager)"
fi

if [[ -n "$SDK_MANAGER" && -n "$ANDROID_SDK_DIR" ]]; then
  export ANDROID_HOME="$ANDROID_SDK_DIR"
  export ANDROID_SDK_ROOT="$ANDROID_SDK_DIR"
  BASHRC_EXPORTS+=("$(format_export_line "ANDROID_HOME" "$ANDROID_SDK_DIR" "" "")")
  BASHRC_EXPORTS+=('export ANDROID_SDK_ROOT="$ANDROID_HOME"')

  MISSING_SDK=()
  [[ -d "$ANDROID_SDK_DIR/platforms/$ANDROID_PLATFORM_VERSION" ]] || MISSING_SDK+=("platforms;$ANDROID_PLATFORM_VERSION")
  [[ -d "$ANDROID_SDK_DIR/build-tools/$ANDROID_BUILD_TOOLS_VERSION" ]] || MISSING_SDK+=("build-tools;$ANDROID_BUILD_TOOLS_VERSION")
  [[ -d "$ANDROID_SDK_DIR/ndk/$ANDROID_NDK_VERSION" ]] || MISSING_SDK+=("ndk;$ANDROID_NDK_VERSION")
  [[ -d "$ANDROID_SDK_DIR/cmake/$ANDROID_CMAKE_VERSION" ]] || MISSING_SDK+=("cmake;$ANDROID_CMAKE_VERSION")

  if [[ "${#MISSING_SDK[@]}" -gt 0 ]]; then
    echo "[setup] Installing Android SDK packages: ${MISSING_SDK[*]}"
    if [[ -w "$ANDROID_SDK_DIR" ]]; then
      (yes 2>/dev/null || true) | "$SDK_MANAGER" --sdk_root="$ANDROID_SDK_DIR" --licenses >/dev/null 2>&1 || true
      "$SDK_MANAGER" --sdk_root="$ANDROID_SDK_DIR" --install "${MISSING_SDK[@]}"
    else
      SDK_DIR_REAL="$(readlink -f -- "$ANDROID_SDK_DIR" 2>/dev/null || true)"
      SDK_MANAGER_REAL="$(readlink -f -- "$SDK_MANAGER" 2>/dev/null || true)"
      if [[ -z "$SDK_DIR_REAL" || ! -d "$SDK_DIR_REAL" || "$SDK_MANAGER_REAL" != "$SDK_DIR_REAL/"* || ! -f "$SDK_MANAGER_REAL" || ! -x "$SDK_MANAGER_REAL" ]]; then
        echo "[error] Refusing to elevate sdkmanager outside existing ANDROID_SDK_DIR: ${SDK_MANAGER_REAL:-$SDK_MANAGER}" >&2
        exit 1
      fi
      if [[ "$(id -u)" -ne 0 ]] && ( ! is_root_owned "$SDK_DIR_REAL" || ! is_root_owned "$SDK_MANAGER_REAL" ); then
        echo "[error] Refusing to elevate non-root-owned Android SDK/sdkmanager under sudo: $SDK_MANAGER_REAL" >&2
        exit 1
      fi
      SDK_ENV_ARGS=()
      if [[ -n "${JAVA_HOME:-}" ]]; then
        reject_control_newlines "JAVA_HOME" "$JAVA_HOME"
        JAVA_HOME_REAL="$(readlink -f -- "$JAVA_HOME" 2>/dev/null || true)"
        if [[ -n "$JAVA_HOME_REAL" && -d "$JAVA_HOME_REAL" && -f "$JAVA_HOME_REAL/bin/java" && -x "$JAVA_HOME_REAL/bin/java" ]]; then
          if [[ "$(id -u)" -eq 0 ]] || ( is_root_owned "$JAVA_HOME_REAL" && is_root_owned "$JAVA_HOME_REAL/bin/java" ); then
            SDK_ENV_ARGS=(env "JAVA_HOME=$JAVA_HOME_REAL")
          fi
        fi
      fi
      (yes 2>/dev/null || true) | run_privileged "${SDK_ENV_ARGS[@]}" "$SDK_MANAGER_REAL" --sdk_root="$SDK_DIR_REAL" --licenses >/dev/null 2>&1 || true
      run_privileged "${SDK_ENV_ARGS[@]}" "$SDK_MANAGER_REAL" --sdk_root="$SDK_DIR_REAL" --install "${MISSING_SDK[@]}"
    fi
  else
    echo "[ok] Android SDK packages present ($ANDROID_PLATFORM_VERSION, build-tools $ANDROID_BUILD_TOOLS_VERSION, NDK $ANDROID_NDK_VERSION, CMake $ANDROID_CMAKE_VERSION)"
  fi
else
  echo "[opt] Android sdkmanager not found; skipping Android SDK/NDK setup"
fi

# 6. Prepare verified xiph/opus source for offline Android :audio-capture native builds.
reject_control_newlines "OPUS_SOURCE_DIR" "$OPUS_DIR"
RESOLVED_OPUS_DIR="$(realpath -m -- "$OPUS_DIR" 2>/dev/null || true)"
if [[ -z "$RESOLVED_OPUS_DIR" ]]; then
  echo "[error] Could not resolve OPUS_SOURCE_DIR (possible symlink loop): $OPUS_DIR" >&2
  exit 1
fi

if [[ "$OPUS_SOURCE_WAS_SET" -eq 1 && "$RESOLVED_OPUS_DIR" != "$DEFAULT_OPUS_DIR" ]]; then
  if [[ -f "$RESOLVED_OPUS_DIR/CMakeLists.txt" ]]; then
    echo "[ok] Using caller-provided OPUS_SOURCE_DIR=${RESOLVED_OPUS_DIR} (read-only)"
    OPUS_DIR="$RESOLVED_OPUS_DIR"
  else
    echo "[error] OPUS_SOURCE_DIR is set to '${RESOLVED_OPUS_DIR}' without CMakeLists.txt; refusing to overwrite custom directory." >&2
    exit 1
  fi
else
  EXPECTED_OPUS_SHA="${OPUS_SHA256:-}"
  if [[ -z "$EXPECTED_OPUS_SHA" ]]; then
    if [[ "$OPUS_VERSION" == "$DEFAULT_OPUS_VERSION" ]]; then
      EXPECTED_OPUS_SHA="$DEFAULT_OPUS_SHA256"
    else
      echo "[error] OPUS_SHA256 must be provided when overriding OPUS_VERSION (${OPUS_VERSION})." >&2
      exit 1
    fi
  elif [[ ! "$EXPECTED_OPUS_SHA" =~ $SHA256_RE ]]; then
    echo "[error] Invalid OPUS_SHA256 (expected 64 lowercase hex chars)." >&2
    exit 1
  fi
  OPUS_DIR="$DEFAULT_OPUS_DIR"
  install_managed_opus "$DEFAULT_OPUS_DIR" "$OPUS_VERSION" "$EXPECTED_OPUS_SHA"
fi

export OPUS_SOURCE_DIR="$OPUS_DIR"
BASHRC_EXPORTS+=("$(format_export_line "OPUS_SOURCE_DIR" "$OPUS_DIR" "$DEFAULT_OPUS_DIR" '"$HOME/.local/src/opus"')")

# 7. Persist managed exports at the top of ~/.bashrc (before any interactive guard),
#    preserving symlinks, trailing newlines, and existing interactive configuration.
BASHRC_BLOCK="$(printf '%s\n' "${BASHRC_EXPORTS[@]}")"
update_bashrc_block "$BASHRC_BLOCK"

# 8. Enable full-branch remote fetch for Gitflow (single-branch clones omit origin/develop)
#    and activate shared repository git hooks via scripts/setup-dev.mjs.
if git -C "$REPO_ROOT" remote get-url origin >/dev/null 2>&1; then
  ORIGIN_FETCH_SPECS="$(git -C "$REPO_ROOT" config --get-all remote.origin.fetch 2>/dev/null || true)"
  if ! grep -qxF -- '+refs/heads/*:refs/remotes/origin/*' <<< "$ORIGIN_FETCH_SPECS"; then
    git -C "$REPO_ROOT" config --replace-all remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  fi
  if ! git -C "$REPO_ROOT" rev-parse --verify --quiet refs/remotes/origin/develop >/dev/null; then
    git -C "$REPO_ROOT" fetch origin develop:refs/remotes/origin/develop --quiet || true
  fi
fi

node "$REPO_ROOT/scripts/setup-dev.mjs"
