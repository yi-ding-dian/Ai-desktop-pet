# deploy — 打包与发布

把项目打成「目标机免装 Node / Python」的分发包（Linux 的 AppImage/deb、Windows 的 NSIS 安装包 + portable 单文件）。
打包脚本会先回到项目根目录（脚本自己 `cd`，不用手动切目录），再依次：electron-vite 打前端 → electron-builder 出安装包。
后端（local-server）已内嵌在 Electron 主进程里（`desktop/electron/local-server/`），不再单独打包 Python 子进程。

> **只想把应用跑起来看看**（源码运行、开发调试）：用项目根的 `run.bat`（Windows）/ `run.sh`（Linux）——一键自举依赖并启动 dev（改代码即时生效），那是另一件事，不在这个目录里。
> 那句等价于手动 `cd desktop && npm run dev`，前提是 `desktop/node_modules` 已就绪——run 脚本就是替你准备这一处的。

| 脚本 | 平台 | 用途 |
|---|---|---|
| `build.bat` | Windows | 一键全量打包（electron-vite 构建 + NSIS 安装包 + portable 单文件）；双击即跑 |
| `build.sh` | Linux | 一键打包（AppImage；`--with-deb` 另出 deb） |

> **各平台包必须在各平台上打**：`sqlite3` 是 N-API 原生模块（`.node` 二进制），必须按本机平台安装/构建，所以 Linux 上打不出 Windows 包（反之亦然）。

> **打包脚本的防护**：`build.bat` / `build.sh` 在动手前统一检查——node/npm/npx 是否可用、应用是否还在运行（dev Electron 或安装版/便携版；文件被占用会导致打包失败）、`desktop/node_modules` 与 electron-builder 是否完整；并探测 `sqlite3` 能否在 Electron 里加载，不能则按 `NAPI_VERSION=6` 重建。首次 `npm install` 的 Electron 运行时下载默认走 npmmirror（想用官方源先自行 `set`/`export` 同名 `ELECTRON_MIRROR`）。

| 产物（落在 `deploy/release/`，已 gitignore） | 平台 | 大小（实测） |
|---|---|---|
| `ai-desktop-pet-<版本>-<arch>.AppImage` | Linux | 见 `packaging-report.md`——免安装单文件，双击即跑 |
| `ai-desktop-pet-<版本>-<arch>.deb` | Linux | 见 `packaging-report.md`——`sudo dpkg -i` 安装，装到 `/opt/AI 桌面宠物/` |
| `ai-desktop-pet-<版本>-x64-portable.exe` | Windows | 免安装单文件，双击即跑（对标 AppImage） |
| `ai-desktop-pet-<版本>-x64-setup.exe` | Windows | NSIS 安装包，装到 `%LOCALAPPDATA%\Programs\`（免管理员/UAC） |

> **文件名一律 ASCII，界面名称保持中文**：`productName`（应用菜单、窗口标题、安装目录）是「AI 桌面宠物」，而产物文件名写死前缀 `ai-desktop-pet-`（在 `desktop/electron-builder.yml` 的 `artifactName` 里）。原因：中文文件名在下载 URL 里会被百分号编码、命令行和传输环节容易乱码。
> 产物目录由 electron-builder.yml 的 `directories.output` 统一指定（已加进根 `.gitignore`）。目录里除最终产物外还有 `linux-unpacked/` 等中间文件，可以无视。

## Linux：`./build.sh`

```bash
./deploy/build.sh             # 只打 AppImage
./deploy/build.sh --with-deb  # AppImage + deb（deb 打一次约 3 分钟，首次要下 fpm）
```

命令行等价：

```bash
cd desktop
npm run dist:linux       # electron-vite build + electron-builder --linux AppImage
npm run dist:linux-deb   # 同上 + deb
```

> **打包前先停掉 dev 应用**：`npm run dev`（electron-vite dev）与 `electron-vite build` 共用 `desktop/out/`，会互相污染。build.sh 检测到 dev 在跑会直接报错退出。停/恢复：
>
> ```bash
> pkill -f "[e]lectron-vite dev"          # 方括号技巧：防 pkill 误杀自身命令行
> pkill -f "[A]i-desktop-pet/desktop/node_modules/electron/dist"   # 清 Electron 主进程
> # ……打包……
> cd desktop && nohup npm run dev > /tmp/pet-dev.log 2>&1 &        # 恢复
> ```

## 产物怎么用

**AppImage**：下载后 `chmod +x`（或文件管理器直接双击），运行即开宠物窗口。无需安装、无需 root。
本机（Deepin/X11，双显示器）实测：不加 `--no-sandbox` 可直接跑（内核支持非特权 user namespace）。若目标机报 sandbox 相关错误，加 `--no-sandbox` 即可（或装 `libfuse2`/启用 userns）。

**deb**：`sudo dpkg -i ai-desktop-pet-<版本>-amd64.deb`，从应用菜单启动。依赖已在包声明里（libgtk-3-0、libnss3、libsecret-1-0 等），缺失时 `sudo apt -f install` 补。

**数据目录**：应用数据（config.toml / pet.db / logs）在 `~/.config/ai-desktop-pet/`，正式包与 dev 共用同一目录——换包不丢数据。AppImage 支持 `--user-data-dir=<路径>` 指定独立数据目录（自测常用，避免碰真实数据）。

## Windows：双击 `build.bat`

```bat
build.bat           :: 全量：electron-vite 构建 + NSIS 安装包 + portable 单文件
```

- 旧参数 `1/3/5/9` 已废弃：Windows 的 NSIS/portable 使用 NSIS 自带的 zlib，electron-builder 的 7z 压缩级别环境变量对它们无效；传了也不影响产物。
- 只想验证应用能否运行：`cd desktop && npm run build && npx electron-builder --win --dir`，约 20s，产物在 `deploy/release/win-unpacked/`，不生成安装包。
- 首次运行会自动 `npm install`（含 Electron 运行时下载，首次较慢），并探测/重建 sqlite3 原生模块（NAPI_VERSION=6）。结束时打印 `deploy\release\` 下的产物名。

命令行等价：

```bash
cd desktop
npm run dist:win            # electron-vite build + electron-builder --win（nsis + portable）
npm run dist:win-nsis       # 只出安装包
npm run dist:win-portable   # 只出免安装单文件
```

> **打包前先停掉 dev 应用**：`npm run dev` 与 `electron-vite build` 共用 `desktop/out/`，会互相污染。build.bat 检测到 `electron.exe` 在跑会直接报错退出；手动跑 `npm run dist:win*` 没有这层保护，自己先关掉 dev 终端。

**Windows 打包机前置条件**：Node（`npm` 在 PATH）+ `desktop/node_modules`（没有就 `cd desktop && npm install`）+ 能编译原生模块的工具链（VS Build Tools，仅在 sqlite3 预编译包不可用时才会用到）。

**Windows 侧数据目录**：`%APPDATA%\AI 桌面宠物\`（config.toml / pet.db / logs），安装包与 portable
版共用同一目录——换包不丢数据。密钥读取走系统 Credential Manager（`ai-desktop-pet` 条目，与旧版 Python keyring 同名兼容），必要时回退 `llm_secret.json` / 环境变量。

## 打包机前置条件

- Node（`npm` 在 PATH）+ `desktop/node_modules`（没有就 `cd desktop && npm install`）
- `sqlite3` 可由 Electron 加载：打包脚本会自动探测，不通过则以 `--napi_build_version=6` 源码重建（需 gcc/make/python3）
- 首次打包需联网：electron-builder 首次下载 fpm/appimage 工具（之后走 `~/.cache/electron-builder` 缓存）
- electron-builder 不会从 GitHub 重下 Electron：yml 里 `electronDist` 指到 `node_modules/electron/dist`

## 产物构成与体积

见 `deploy/packaging-report.md`（阶段 4 迁移 Node 后重新实测，含与迁移前对比）。

## 坑（都踩过，改前先看）

1. **dev 与打包共用 `desktop/out/`**：先停 dev 再 build（build.sh 有检测报错兜底）。`pkill -f` 请带方括号技巧（`"[e]lectron-vite dev"`），否则会误杀执行命令的 shell 自己。
2. **node_modules 生产依赖必须随包**：主进程用 `externalizeDepsPlugin()`，`ws / sqlite3 / xlsx / pdfjs-dist / dbus-next / edge-tts-universal / smol-toml / fast-xml-parser / undici` 在运行期从 `node_modules` 解析，electron-builder 按 `package.json` 的 `dependencies` 自动收集进 asar；纯渲染层依赖（react / react-dom / three / highlight.js / markdown-it）已移到 `devDependencies`，由 vite 打进 renderer bundle，不再进包。
3. **`asarUnpack` 三件套**：`sqlite3`（原生 `.node`）、`pdfjs-dist` / `dbus-next`（CJS 主进程用变量模块名动态 `import()`，Node 的 ESM loader 不能读 asar 内路径）必须在 `electron-builder.yml` 的 `asarUnpack` 里解包到 `app.asar.unpacked`。
4. **sqlite3 必须按 NAPI_VERSION=6 构建**：本机 gcc/glibc 条件下源码编译要显式 `npm rebuild sqlite3 --build-from-source --napi_build_version=6`，否则二进制按新 Node 的 N-API 版本编译，在 Electron 33（Node 20）里加载会段错误。`run.sh` / `build.sh` / `build.bat` / CI 都会探测并重建；`electron-builder.yml` 设 `npmRebuild: false` 避免二次重编译。
5. **deb 打包要 `homepage`**（fpm 强制），只能写在 `package.json`（electron-builder.yml 顶层不认这个字段）。首次打 deb 会下载 fpm（约 2 分钟），之后走缓存。
6. **AppImage 压缩算法保持 gzip**（electron-builder 默认）。样板项目实测：换 xz 产物小 22% 但冷启动 1s → 22s（每次启动都从 squashfs 惰性解压，不吃页缓存）。别改。
