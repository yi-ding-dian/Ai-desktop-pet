#!/bin/bash
# AI 桌面宠物 Linux 打包脚本（electron-vite 构建 + electron-builder 打包）
# 产物：deploy/release/ai-desktop-pet-<版本>-<arch>.AppImage（免安装单文件；--with-deb 另出 deb）
# 说明：内置 Electron 运行时与内嵌 Node 本地服务（local-server），目标机无需安装 Node/Python
# 用法：./deploy/build.sh [--with-deb]
set -euo pipefail
# 脚本在 deploy/ 下，先回到项目根（npm / electron-builder 都要求项目根为工作目录）
cd "$(dirname "$0")/.."

# 国内网络：Electron 运行时 / electron-builder 工具包默认走 npmmirror（首次打包会下载，
# 官方源在部分网络下会静默卡住）。想用官方源先自行 export 同名变量。
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"

WITH_DEB=0
for arg in "$@"; do
  case "$arg" in
    --with-deb) WITH_DEB=1 ;;
    *) echo "未知参数：$arg（可用：--with-deb）" >&2; exit 2 ;;
  esac
done

echo "== 0/3 前置检查 =="

# 工具链预检：缺 node/npm/npx 直接报错，不再跑到一半才失败
for cmd in node npm npx; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "[错误] 未找到 $cmd：请先安装 Node.js（含 npm/npx）并加入 PATH" >&2
    exit 1
  fi
done

# 应用运行中禁止打包：electron-builder 会读写 desktop/out 与资源目录，
# 运行中的实例还会占住产物文件（Linux 上表现是改名/删除失败）。
if pgrep -f "node_modules/electron/dist/electron" >/dev/null 2>&1 || pgrep -x ai-desktop-pet >/dev/null 2>&1; then
  echo "[错误] 检测到 AI 桌面宠物正在运行（开发态或已安装实例），请先退出再打包。" >&2
  exit 1
fi

# dev 应用与 electron-vite build 共用 desktop/out/，会互相污染（见 README「坑」）
if pgrep -f "[e]lectron-vite dev" >/dev/null; then
  echo "⚠️  检测到 electron-vite dev 正在运行：build 会覆盖它使用的 desktop/out/。" >&2
  echo "   请先停掉再打包：pkill -f \"[e]lectron-vite dev\"（打包完再 npm run dev 恢复）" >&2
  exit 1
fi

if [ ! -d desktop/node_modules ]; then
  echo "缺少 desktop/node_modules（先：cd desktop && npm install）" >&2
  exit 1
fi
if [ ! -x desktop/node_modules/.bin/electron-builder ]; then
  echo "· 首次打包：安装 electron-builder（npm install）…"
  (cd desktop && npm install)
fi
if [ ! -x desktop/node_modules/.bin/electron-builder ]; then
  echo "[错误] npm install 后仍找不到 electron-builder（检查网络/镜像与 package.json）" >&2
  exit 1
fi

# sqlite3 是 N-API 原生模块：必须以 NAPI_VERSION=6 构建，才能同时被 Node 22 与 Electron 33（Node 20）
# 加载；预编译包不可用/ABI 不匹配时按 NAPI_VERSION=6 重建（否则 Electron 里加载会段错误）。
if ! (cd desktop && ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron -e "require('sqlite3')" >/dev/null 2>&1); then
  echo "· 重建 sqlite3 原生模块以兼容 Electron（NAPI_VERSION=6）…"
  (cd desktop && npm rebuild sqlite3 --build-from-source --napi_build_version=6)
fi

echo "== 1/3 electron-vite build =="
(cd desktop && npm run build)

echo "== 2/3 electron-builder 打 AppImage $([ "$WITH_DEB" = 1 ] && echo "+ deb") =="
if [ "$WITH_DEB" = 1 ] && ! command -v fakeroot >/dev/null; then
  echo "要打 deb 需要 fakeroot（sudo apt install fakeroot），本次跳过 deb" >&2
  WITH_DEB=0
fi
if [ "$WITH_DEB" = 1 ]; then
  (cd desktop && npx electron-builder --linux AppImage deb)
else
  (cd desktop && npx electron-builder --linux AppImage)
fi

echo "== 3/3 完成，产物在 deploy/release/ =="
ls -lh deploy/release/ | grep -Ei "appimage|\.deb" || ls -lh deploy/release/ || true
