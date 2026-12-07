#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.cargo/bin:$HOME/.local/opt/node-v26.13.0-darwin-arm64/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${PROJECT_DIR}/dist/desktop"

AIRNOTE_URL="${AIRNOTE_URL:-}"
if [[ -z "${AIRNOTE_URL}" ]]; then
  echo "✖ 请通过 AIRNOTE_URL 指定目标 AirNote 实例地址，例如：" >&2
  echo "  AIRNOTE_URL=\"https://note.example.com\" ./deploy/build-desktop-pake.sh" >&2
  exit 1
fi
APP_NAME="${APP_NAME:-AirNote Cloud}"
APP_IDENTIFIER="${APP_IDENTIFIER:-com.airnote.cloud.desktop}"
PKG_VERSION="$(node -p "require('${PROJECT_DIR}/package.json').version")"
APP_VERSION="${APP_VERSION:-${PKG_VERSION}}"

if ! command -v pake >/dev/null 2>&1; then
  echo "✖ 未找到 pake 命令，请先执行：npm install -g pake-cli" >&2
  exit 1
fi

if ! command -v cargo >/dev/null 2>&1 || ! command -v rustc >/dev/null 2>&1; then
  echo "✖ 未找到 Rust/Cargo 工具链，请先安装 rustup 并确保 ~/.cargo/bin 在 PATH 中。" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"

ICON_SRC="${PROJECT_DIR}/public/icon-512.png"
ICONSET_DIR="${OUT_DIR}/AirNote.iconset"
ICNS_PATH="${OUT_DIR}/AirNote.icns"

if [[ "$(uname -s)" == "Darwin" ]]; then
  rm -rf "${ICONSET_DIR}"
  mkdir -p "${ICONSET_DIR}"
  sips -z 16 16     "${ICON_SRC}" --out "${ICONSET_DIR}/icon_16x16.png" >/dev/null
  sips -z 32 32     "${ICON_SRC}" --out "${ICONSET_DIR}/icon_16x16@2x.png" >/dev/null
  sips -z 32 32     "${ICON_SRC}" --out "${ICONSET_DIR}/icon_32x32.png" >/dev/null
  sips -z 64 64     "${ICON_SRC}" --out "${ICONSET_DIR}/icon_32x32@2x.png" >/dev/null
  sips -z 128 128   "${ICON_SRC}" --out "${ICONSET_DIR}/icon_128x128.png" >/dev/null
  sips -z 256 256   "${ICON_SRC}" --out "${ICONSET_DIR}/icon_128x128@2x.png" >/dev/null
  sips -z 256 256   "${ICON_SRC}" --out "${ICONSET_DIR}/icon_256x256.png" >/dev/null
  sips -z 512 512   "${ICON_SRC}" --out "${ICONSET_DIR}/icon_256x256@2x.png" >/dev/null
  sips -z 512 512   "${ICON_SRC}" --out "${ICONSET_DIR}/icon_512x512.png" >/dev/null
  sips -z 1024 1024 "${ICON_SRC}" --out "${ICONSET_DIR}/icon_512x512@2x.png" >/dev/null
  iconutil -c icns "${ICONSET_DIR}" -o "${ICNS_PATH}"
  rm -rf "${ICONSET_DIR}"
fi

cd "${OUT_DIR}"

echo "=== Building ${APP_NAME} desktop app via Pake ==="
echo "Target URL : ${AIRNOTE_URL}"
echo "Output Dir : ${OUT_DIR}"

EXTRA_ARGS=()
if [[ -f "${ICNS_PATH}" ]]; then
  EXTRA_ARGS+=(--icon "${ICNS_PATH}")
fi

# Patch Pake macOS app menu ("Pake" -> "${APP_NAME}" / "About ${APP_NAME}") and remove Help menu during build, then restore cleanly
PAKE_MENU_RS=""
PAKE_MENU_BAK=""
cleanup_pake_patch() {
  if [[ -n "${PAKE_MENU_BAK}" && -f "${PAKE_MENU_BAK}" && -n "${PAKE_MENU_RS}" ]]; then
    mv -f "${PAKE_MENU_BAK}" "${PAKE_MENU_RS}"
  fi
}
trap cleanup_pake_patch EXIT

if [[ "$(uname -s)" == "Darwin" ]]; then
  PAKE_CLI_JS="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$(command -v pake)")"
  PAKE_PKG_DIR="$(cd "$(dirname "${PAKE_CLI_JS}")/.." && pwd)"
  CANDIDATE_MENU="${PAKE_PKG_DIR}/src-tauri/src/app/menu.rs"
  if [[ -f "${CANDIDATE_MENU}" ]]; then
    PAKE_MENU_RS="${CANDIDATE_MENU}"
    PAKE_MENU_BAK="${CANDIDATE_MENU}.airnote.bak"
    cp "${PAKE_MENU_RS}" "${PAKE_MENU_BAK}"
    APP_NAME_ENV="${APP_NAME}" MENU_RS_PATH="${PAKE_MENU_RS}" node -e '
      const fs = require("fs");
      const p = process.env.MENU_RS_PATH;
      const appName = process.env.APP_NAME_ENV;
      let src = fs.readFileSync(p, "utf8");
      src = src.replace(
        "let app_menu = Submenu::new(app, \"Pake\", true)?;",
        `let app_menu = Submenu::new(app, ${JSON.stringify(appName)}, true)?;`
      );
      src = src.replace(
        "Some(\"Pake\"),",
        `Some(${JSON.stringify(`About ${appName}`)}),`
      );
      src = src.replace(
        /let pake_version = env!\("CARGO_PKG_VERSION"\);\r?\n\s*let pake_menu_item_title = format!\("Built with Pake V\{\}", pake_version\);\r?\n/,
        ""
      );
      src = src.replace(
        /\s*menu\.append\(&help_menu\(app, &pake_menu_item_title\)\?\)\?;\r?\n/,
        "\n"
      );
      src = src.replace(
        "fn help_menu(",
        "#[allow(dead_code)]\nfn help_menu("
      );
      fs.writeFileSync(p, src, "utf8");
    '
    echo "Patched Pake macOS menu -> app: ${APP_NAME} (About ${APP_NAME}), removed Help menu"
  fi
fi

pake "${AIRNOTE_URL}" \
  --name "${APP_NAME}" \
  --title "${APP_NAME}" \
  --identifier "${APP_IDENTIFIER}" \
  --app-version "${APP_VERSION}" \
  --width 1360 \
  --height 860 \
  --min-width 800 \
  --min-height 600 \
  --enable-find \
  "${EXTRA_ARGS[@]}"
