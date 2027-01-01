#!/usr/bin/env bash
# AI 桌面宠物 —— 源码运行（热启动，不打包）
# 做什么：准备依赖（首次）→ 启动 electron-vite dev（改代码即时生效，无需重新打包）
# 后端服务由 Electron 主进程内嵌的 local-server（Node/TypeScript）提供，无需单独启动，也不依赖 Python。
#
# 用法：
#   ./run.sh          准备依赖并启动（默认；Ctrl+C 结束）
#   ./run.sh deps     只准备依赖、不启动（排查环境问题时用）
#
# 本脚本只自举这一处依赖：
#   desktop/node_modules  桌面端依赖（含 Electron 运行时，首次较慢）
#
# 对应 Windows 的 run.bat，两边做的是同一件事。Windows 下本脚本在 Git Bash / MSYS 里也能跑。
# 脚本名用 ASCII 而不是「运行.sh」：Linux 上这个脚本主要是敲的（./run.sh），
# 中文名每次都得切输入法；而 .bat 是双击的，名字永远不用敲。
set -euo pipefail
# 脚本在项目根：先 cd 过去（npm 的相对路径依赖它）
cd "$(dirname "$0")"

MODE="${1:-run}"
case "$MODE" in
  run|deps) ;;
  *) echo "未知参数：$MODE（用法：./run.sh [deps]；不带参数=启动）" >&2; exit 2 ;;
esac

echo "== 1/2 检查 Node =="
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[失败] 未找到 node/npm。请先安装 Node（https://nodejs.org，建议 LTS），装完重开终端。" >&2
  exit 1
fi
echo "· node $(node -v)"

echo "== 2/2 桌面端依赖 =="
# 依赖探针：node_modules 在但关键包缺失（比如同步了新 package.json 没 npm install）也要补装。
# 只判断目录存在是不够的——曾因漏装 @earendil-works/pi-agent-core 导致 vite 构建直接失败。
# 用「package.json 文件存在」判断，不用 require.resolve：pi-agent-core/pi-ai 是 ESM-only
# （exports 没有 CommonJS 入口），CJS 的 require.resolve 永远解析不到，会误判成没装。
# 新增 package.json 依赖时记得同步加到这里（尤其 Electron 主进程会 import 的包）。
DESKTOP_PROBE='const fs=require("fs"),path=require("path");for(const p of ["@earendil-works/pi-agent-core","@earendil-works/pi-ai","electron","vite","ws","sqlite3","xlsx","pdfjs-dist","dbus-next","edge-tts-universal","smol-toml","fast-xml-parser"])fs.accessSync(path.join("node_modules",p,"package.json"))'
INSTALL_DEPS=0
if [ ! -d desktop/node_modules ]; then
  echo "· 首次运行：npm install（含 Electron 运行时下载，首次较慢）…"
  INSTALL_DEPS=1
elif ! (cd desktop && node -e "$DESKTOP_PROBE") >/dev/null 2>&1; then
  echo "· 检测到依赖缺失（node_modules 不完整），执行 npm install…"
  INSTALL_DEPS=1
else
  echo "· 已存在，跳过"
fi

if [ "$INSTALL_DEPS" = "1" ]; then
  # 国内网络下 Electron 二进制要走镜像，否则会长时间静默卡住；已自行设置则不覆盖
  export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
  if ! (cd desktop && npm install); then
    echo "[失败] npm install 失败，检查网络后重试。" >&2
    exit 1
  fi
fi

# sqlite3 是 N-API 原生模块：本机源码编译时必须以 NAPI_VERSION=6 构建，否则二进制按新 Node 的
# N-API 版本编译，在 Electron 33（Node 20）里会段错误。预编译包不可用/ABI 不匹配时自动重建。
if ! (cd desktop && ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron -e "require('sqlite3')" >/dev/null 2>&1); then
  echo "· 重建 sqlite3 原生模块以兼容 Electron（NAPI_VERSION=6）…"
  (cd desktop && npm rebuild sqlite3 --build-from-source --napi_build_version=6) || \
    echo "[警告] sqlite3 重建失败：本地服务可能无法打开数据库，请检查编译工具链（gcc/make/python3）" >&2
fi

if [ "$MODE" = "deps" ]; then
  echo "依赖已就绪（deps 模式：不启动）。直接 ./run.sh 即可跑起来。"
  exit 0
fi

echo "== 启动（本地服务由 Electron 主进程内嵌启动；Ctrl+C 结束）=="
cd desktop && exec npm run dev
