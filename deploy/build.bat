@echo off
setlocal
chcp 936 >nul
rem 脚本在 deploy\ 下，先回到项目根目录（npm / electron-builder 都要在项目根跑）
cd /d "%~dp0.."

rem ============================================
rem  Windows 一键打包：electron-vite 构建 + electron-builder 安装包
rem  产物（落在 deploy\release\）：
rem    ai-desktop-pet-<版本>-x64-setup.exe     安装包（NSIS，装到 %LOCALAPPDATA%\Programs\）
rem    ai-desktop-pet-<版本>-x64-portable.exe  免安装单文件，双击即跑（对标 Linux 的 AppImage）
rem  目标机免装 Node（Electron 运行时与内嵌本地服务都打进包里）
rem
rem  用法：双击运行（构建 + 安装包）。构建前会自动 npm install 并在需要时重建 sqlite3 原生模块。
rem  注意：**Windows 包必须在 Windows 上打**——sqlite3 是原生模块，需在目标平台上安装/编译。
rem ============================================

rem --------------------------------------------
rem  旧参数 1/3/5/9 已废弃：electron-builder 的 7z 压缩级别只作用于归档类目标；
rem  Windows 的 NSIS/portable 用 NSIS 自带的 zlib，传参数不会改变产物。
rem --------------------------------------------

rem --------------------------------------------
rem  国内网络：electron-builder 首次运行要从 GitHub 下 winCodeSign / nsis 工具包（会卡死），
rem  Electron 运行时二进制（npm install 时下载）同样容易静默卡住——两者未显式指定镜像时
rem  都走 npmmirror。想用官方源就自己先 set 同名变量。
rem --------------------------------------------
if not defined ELECTRON_BUILDER_BINARIES_MIRROR (
  set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
)
if not defined ELECTRON_MIRROR (
  set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
)

echo ============================================
echo  AI 桌面宠物 Windows 打包（全量）
echo ============================================
echo.

rem --------------------------------------------
rem  工具链与运行态预检：缺 Node 直接报错；应用运行中禁止打包（文件被占用会让
rem  electron-builder 失败，运行中的 dev 实例也会读写 desktop\out）。
rem --------------------------------------------
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 node：请先安装 Node.js 并加入 PATH
  goto :fail
)
where npm >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 npm：请先安装 Node.js（含 npm）并加入 PATH
  goto :fail
)
where npx >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 npx：请先安装 Node.js（含 npx）并加入 PATH
  goto :fail
)

tasklist /FO CSV 2>nul | "%SystemRoot%\System32\findstr.exe" /I /C:"ai-desktop-pet" /C:"AI 桌面宠物.exe" >nul
if not errorlevel 1 (
  echo [错误] 检测到 AI 桌面宠物正在运行（安装版/便携版），请先从托盘菜单退出再打包。
  goto :fail
)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "if (Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*Ai-desktop-pet*' }) { exit 1 }"
if errorlevel 1 (
  echo [错误] 检测到开发态 Electron 正在运行（npm run dev），请先停掉再打包。
  goto :fail
)

if not exist "desktop\node_modules" (
  echo [1/3] 首次打包，先装桌面端依赖 npm install ...
  pushd desktop
  call npm install
  if errorlevel 1 (popd & goto :err_npm)
  popd
) else (
  echo [1/3] 桌面端依赖已存在，跳过安装
)
if not exist "desktop\node_modules\.bin\electron-builder.cmd" (
  echo [错误] 缺少 electron-builder（npm install 可能未完成）
  echo        删掉 desktop\node_modules 后重新运行本脚本，让依赖完整安装。
  goto :fail
)
set "ELECTRON_RUN_AS_NODE=1"
"desktop\node_modules\electron\dist\electron.exe" -e "require('sqlite3')" >nul 2>nul
if errorlevel 1 (
  echo · 重建 sqlite3 原生模块以兼容 Electron（NAPI_VERSION=6）...
  pushd desktop
  call npm rebuild sqlite3 --build-from-source --napi_build_version=6
  if errorlevel 1 (popd & goto :err_sqlite)
  popd
)
set "ELECTRON_RUN_AS_NODE="

echo.
echo [2/3] electron-vite build ...
pushd desktop
call npm run build
if errorlevel 1 (popd & goto :err_build)
popd

echo.
echo [3/3] electron-builder 打 Windows 包（nsis + portable）...
pushd desktop
call npx electron-builder --win nsis portable
if errorlevel 1 (popd & goto :err_pack)
popd

echo.
echo ============================================
echo  打包完成，产物在 deploy\release\：
echo ============================================
dir /b "deploy\release\*.exe" 2>nul
echo.
echo 目录：%CD%\deploy\release
echo 提示：exe 未签名，首次运行若被 SmartScreen 拦，点「更多信息 → 仍要运行」即可。
pause
exit /b 0

:err_npm
echo [失败] npm install 失败，请检查网络后重试。
goto :fail
:err_sqlite
echo [失败] sqlite3 原生模块重建失败：请检查编译工具链（Node/Python/构建工具）。
goto :fail
:err_build
echo [失败] 前端构建失败，请查看上方日志。
goto :fail
:err_pack
echo [失败] electron-builder 打包失败。
echo        若是首次运行卡在下载 nsis/winCodeSign，确认镜像变量生效：
echo          ELECTRON_BUILDER_BINARIES_MIRROR=%ELECTRON_BUILDER_BINARIES_MIRROR%
goto :fail
:fail
pause
exit /b 1
