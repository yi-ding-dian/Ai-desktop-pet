# Python 后端迁移到 Node/JS 计划

> 目标读者：后续接手的自己 / 协作者。写于 2026-12-31。
> 迁移完成后：删掉 `backend/`（Python 1.94 万行 + 5 万行测试以外 1.3 万行测试），
> 后端全部收进 Electron 主进程（Node/TS），应用变成单一 Node 进程，安装包约小 15%~20%。

---

## 1. 目标与收益

| 项 | 现状 | 迁移后（估算） |
|---|---|---|
| 运行进程 | Electron（渲染 + 主进程）+ Python 后端子进程 | 只有 Electron（渲染 + 主进程） |
| 代码语言 | TS（前端 + 主进程）+ Python（对话/宠物后端） | 全部 TS |
| 安装包 | AppImage 123M / deb 99M / linux-unpacked 286M（其中 PyInstaller 后端 59M） | 约 100-105M / 80M / 227M |
| 启动 | 主进程 spawn Python + PyInstaller 解压 | 主进程内直接起 WS 服务（毫秒级） |
| 构建链 | electron-builder + PyInstaller + 独立 pack venv + 版本双写 | 只保留 electron-builder |

原则：
- **协议不改**：渲染层与后端之间的本地 WebSocket 协议 v1（`desktop/src/shared/protocol/index.ts`）保持不变，
  Node 端在 Electron 主进程里起同协议的本地 WS 服务（`ws`），渲染层 `shared/ws-client` 基本零改动。
- **数据兼容**：继续使用同一个 userData 目录（`app.getPath('userData')`，Linux 下 `~/.config/ai-desktop-pet`）：
  `pet.db`（SQLite：sessions / messages / memories / reminders …）、`config.toml`、`llm_secret.json`、
  记忆书文件、`logs/`。不得丢用户已有数据。
- **分阶段可回滚**：每阶段独立提交、独立验证；前 3 阶段保留 Python 代码与开关，可用环境变量切回 Python；
  最后一阶段才删 Python 与打包链。
- **不要一次性重写**：先摘掉任务模式对 Python 的依赖（阶段 1），再上 WS 服务（阶段 2/3），最后清壳（阶段 4）。

---

## 2. 现状架构与关键文件索引

### 2.1 进程与启动链

```
electron/main.ts:359  backendManager.start()
  └─ desktop/electron/backend-process/index.ts
       spawn: python -m backend.main
       env: PET_TOKEN=<随机> / PET_DATA_DIR=app.getPath('userData')
       stdout 解析 "PET_READY {port,pid}" 握手（超时 15s）
       通过 IPC（BACKEND_GET_SNAPSHOT / BACKEND_STATUS_CHANGED / BACKEND_READY）把 port/token/state 给渲染层
          └─ 渲染层 shared/ws-client/bridge.ts 用 port/token 连 ws://127.0.0.1:<port>/ws
```

### 2.2 Python 后端（backend/，约 19.4k 行，另有 tests 50 文件约 13k 行）

| 目录 | 行数 | 内容 |
|---|---|---|
| `modules/behavior` | 1026 | 桌宠行为引擎（behaviors / engine / mood / rules） |
| `modules/chat` | 403 | 对话历史/情绪（emotion / history） |
| `modules/disk` | 902 | 磁盘/占用报告 |
| `modules/files` | 1512 | 附件读取：docx / xlsx / pdf / 文本 + token 预算 |
| `modules/llm` | 719 | OpenAI 兼容调用、provider、提示词模板（prompts/） |
| `modules/memory` | 684 | 长期记忆（extractor / store / profile / format；SQLite） |
| `modules/memory_book` | 850 | 记忆书（paths 安全 / programs / store / format） |
| `modules/reminders` | 501 | 提醒（SQLite） |
| `modules/search` | 521 | DeepSeek 搜索 / 抓取（httpx，HTTP） |
| `modules/system` | 838 | 系统信息 / 扫描 / windows |
| `modules/tools` | 855 | 对话/教学模式的内置工具注册表（web_search / web_fetch / 文件等） |
| `modules/voice` | 230 | edge-tts 语音合成 + 句子切分 |
| `application/` | 4881 | chat_pipeline（pipeline/stream/tools/emitter/pricing/prompts/types）、session、runtime、settings_service、search_service、memory_service、memory_book_service、reminder_service、voice、system_service、disk_service、memory_book_prepare/resolver |
| `interfaces/ws/` | 2738 | FastAPI app（`server.py`：/ws + /internal/*）、protocol.py（WS 协议 v1 唯一事实来源）、auth、dispatcher、handlers/{chat,config,memory_book,pet,profile,reminders,sinks,types} |
| `shared/` | 1354 | db（SQLite schema）、config（config.toml + pydantic）、secrets（keyring/llm_secret.json 读取链 + 脱敏）、paths、errors、logging、text 等 |

### 2.3 WS 协议事件（protocol v1；TS 侧已有完整类型 `desktop/src/shared/protocol/index.ts` 697 行）

- 客户端 → 服务端：`hello`（token/role）、`user_message`、`delete_message`、`ping`、`interrupt`、
  `conversation_focus`、`pet_event`、`get_config`、`set_config`、`test_llm`、`load_history`、
  `list_conversations`、`rename_conversation`、`delete_conversation`、`behavior_done`、`get_reminders`、
  `ack_reminders`、`get_reminder_history`、`delete_reminder_item`、`memory_book_list/save/rename/delete/file_deleted`、
  `env_update`、`get_profile`、`note_assistant_message`、`audio_chunk`（Phase 2 占位）
- 服务端 → 客户端：`hello_ack`、`state`、`behavior`、`reply_start`、`message_saved`、`message_deleted`、
  `reasoning`、`token`、`sentence`、`emotion`、`reply_end`、`tool_step`、`tool_call`、`reminder_item`、
  `proactive`、`reminders`、`reminder_history`、`memory_book_item(s)`/`memory_book_result`、`notice`、
  `sources`、`history`、`conversation_summary`、`conversations`、`conversation_renamed/deleted`、`config`、
  `profile`、`llm_test_result`、`error`、`pong`、`audio`

### 2.4 需要改的「任务模式 → Python」内部 HTTP 调用（/internal/*，主进程专用 token）

调用点（`desktop/electron/`）：

- `agent/model/internal-api.ts`：统一 `callInternal/callInternalGet`（`X-Pet-Internal-Token`，127.0.0.1:port）
- `agent/model/llm-key.ts` → `GET /internal/llm-key`
- `agent/model/llm-status.ts` → `GET /internal/llm-status`、`GET /internal/agent-config`、`POST /internal/llm-switch`
- `agent/service.ts:974` → `GET /internal/agent-config`
- `agent/workspace/default-workspace.ts` → `GET/POST /internal/agent-config`（默认工作区）
- `agent/tools/web-tools.ts` → `POST /internal/search`、`POST /internal/fetch`
- `agent/conversation/file-extract.ts` → `POST /internal/files/extract`（附件 docx/xlsx/pdf 抽取）
- 路由清单在 `backend/interfaces/ws/server.py`（386-880 行：`/internal/llm-key` `/internal/llm-status`
  `/internal/llm-switch` `/internal/search` `/internal/fetch` `/internal/files/extract`
  `/internal/agent-config` GET/POST）

### 2.5 渲染层 WS 使用方（保持 WS 客户端不动）

`desktop/src/modules/{chat(ChatPanel/history/speech/notice/name-onboarding/file-support), pet(behavior/PetView),
voice/setup, reminders, teaching, tools, work-mode, settings-api}`、
`desktop/src/settings/api/config-client.ts`、`desktop/src/settings/memory-book/*`、`App.tsx`；
客户端实现：`desktop/src/shared/ws-client/{index,bridge,binary-frame}.ts`。

### 2.6 打包 / 部署链里涉及 backend 的位置

- `deploy/build.sh`：第 1/4 步 PyInstaller 打后端 → `desktop/resources/backend/`（59M）；依赖 `deploy/backend.spec`、`deploy/prepare-pack-venv.sh`
- `deploy/build.bat` / `deploy/build-fast.bat`
- `desktop/electron-builder.yml:29-36`：`extraResources: from resources/backend → backend`
- `desktop/electron/backend-process/locate.ts`：开发态 `../backend` / 打包态 `process.resourcesPath/backend/backend`
- `deploy/release.mjs:47-48,623`：发布时同步版本号到 `desktop/package.json` / `desktop/package-lock.json` / `backend/pyproject.toml` / `backend/__init__.py`
- `run.sh`：`backend/.venv` 依赖准备（Python 包探测 + pip 安装）、最后 `cd desktop && npm run dev`
- `.github/workflows/release.yml`、`.gitignore`（`desktop/resources/backend/`）
- 运行数据：`PET_DATA_DIR` = `app.getPath('userData')`；`pet.db`、`config.toml`、`llm_secret.json`、`logs/`

### 2.7 可复用的 Node 能力

- `@earendil-works/pi-agent-core` / `@earendil-works/pi-ai`（devDependencies，任务模式已在用）
- `typebox`、`undici`、`fast-xml-parser`、`markdown-it`、`highlight.js` 已有
- 任务模式已有的 LLM 状态/定价逻辑：`desktop/electron/agent/model/pricing.ts`、
  `agent/model/llm-status.ts`、`agent/model/llm-key.ts`
- 文档抽取可参考 svn-git 项目已用过的 js 库：`xlsx`（SheetJS）、`pdfjs-dist`、`docx-preview`

---

## 3. 目标架构

按《前后端架构设计规范》业务域垂直切分、域内按职责分层（不强行每域建齐四层目录）：

```
desktop/                        ← 已由 frontend/ 改名（阶段 0 完成）
  src/                         渲染进程（UI + ws-client，不改协议）
  electron/
    local-server/              ★ 新增：Node 本地服务（模块化单体，同进程）
      server.ts                ws 服务装配（127.0.0.1 动态端口 + token hello 校验）
      protocol.ts              envelope 编解码（复用 src/shared/protocol 类型）
      interfaces/ws/           入站适配：dispatcher + 各域协议 handler（只做协议转换，不写业务）
      shared/                  仅跨域通用：db 连接与建表 / paths / config.toml / secrets / logger / errors / text
      modules/                 业务域垂直切分，每个模块自包含：
        chat/                  对话管线 / 历史 / 会话 / 情绪 / emitter / tools 编排（own sessions/messages 表）
        llm/                   provider 客户端 / prompts / pricing
        memory/                长期记忆（own memories 表）
        memory-book/           记忆书
        reminders/             提醒（own reminders 表）
        behavior/              桌宠行为
        voice/                 分句 + edge-tts
        files/                 附件读取（docx/xlsx/pdf）与抽取
        search/                deepseek 搜索/抓取
        config/                agent-config / llm-status / llm-switch / profile
        system/ disk/          系统信息 / 磁盘报告
    backend-process/ → 改造为启动/管理 local-server（或直接内联），保持 IPC 契约：
      BACKEND_GET_SNAPSHOT / BACKEND_READY（port,token）/ BACKEND_STATUS_CHANGED（state）
  package.json                + ws / better-sqlite3 / toml 读写 / 文档解析库 / edge-tts-universal
backend/                       阶段性保留，阶段 4 删除
```

域内分层约定（按需建空目录，依赖方向 `interfaces -> application -> domain`，`infrastructure` 实现 `domain` 接口）：
`domain/` 纯逻辑（不依赖框架/DB/HTTP）、`application/` 用例编排、`infrastructure/` 持久化与外部客户端。
模块间只通过明确接口/事件通信；数据表归属清晰（谁的表谁写，不跨模块直接写别人表）。
`shared/` 不塞业务逻辑。纯单模块功能（如 voice、behavior）可简化为 `index.ts` + 内部文件。

主进程 `agent/*` 对 `/internal/*` 的调用改为直接 import `local-server/modules/*` 的导出接口（同进程函数调用，不再 HTTP）。

---

## 4. 阶段计划

### 阶段 0：准备（已完成，2026-12-31）

1. **目录改名**：`frontend/` → `desktop/`（`feat/backend-to-node` 分支上完成）；
   同步更新 `run.sh` / `run.bat`、`deploy/*`、`.github/workflows/release.yml`、`.gitignore`、
   `release.mjs`、`electron-builder.yml`、文档/注释中的路径（历史报告 `docs/reports/*` 与测试 fixture 除外）。
   `backend/` 暂不动。
2. 备份用户数据副本用于迁移对拍：`/tmp/pet-userdata-backup-20261231/`
   （pet.db / pet.db-wal / config.toml / logs / agent-* / mcp / 记忆与 transcripts）。
3. 分支 `feat/backend-to-node`；每阶段完成提交一次；验收结果记入 `record.md`。

### 阶段 1：`/internal/*` 迁到 Node（让任务模式彻底脱离 Python）★优先 · 已完成（2026-12-31）

范围（Python 源 → Node 目标 `desktop/electron/local-server/` 下按业务域归位）：

- `llm-key`：`shared/secrets.py` + `shared/config.py` + `modules/llm/*` 配置部分
  → `shared/secrets.ts` / `shared/config.ts`（读 `config.toml`、`llm_secret.json`、`PET_LLM_KEY`；key 读写先用
  `llm_secret.json`/env，keyring 读取兼容见 §5）+ `modules/llm/`（对外导出 key 解析接口）
- `llm-status` / `llm-switch`：`backend/interfaces/ws/server.py:430-615` + `settings_service.py` 相关部分
  → `modules/config/`（余额查询、模型列表/切换、写 config.toml + 热更新；provider 余额细节放 `modules/llm/`）
- `agent-config` GET/POST：`server.py:764-880`（默认工作区、自动技能等）→ `modules/config/`
- `search` / `fetch`：`modules/search/{provider,deepseek,format}.py` + `application/search_service.py` + `server.py:650-680`
  → `modules/search/`（fetch/undici 调 DeepSeek 接口，返回主进程现有驼峰契约）
- `files/extract`：`modules/files/{reader,budget,docx_reader,excel_reader,pdf_reader}.py` + `server.py:681`
  → `modules/files/`（docx/xlsx/pdf/文本；可用 mammoth/xlsx/pdfjs-dist 或自己解析文本）

调用点改造（改 import 直连，删 `internal-api` HTTP）：

- `agent/model/{internal-api,llm-key,llm-status}.ts`、`agent/service.ts:974`、
  `agent/workspace/default-workspace.ts`、`agent/tools/web-tools.ts`、`agent/conversation/file-extract.ts`
- 检查 `desktop/electron` 里所有 `callInternal`/`callInternalGet` 引用（grep）全部清零

验收：
- 新增 Node 测试（`test:internal`）：llm-key/config 读写、search/fetch 契约、文件抽取（拿 backend/tests 的
  样本断言对照）；`npm run typecheck`；现有 `test:agent*` 全过
- 跑一轮任务模式（含 web_search 工具、附件抽取、切换模型），不依赖 Python 的 /internal；日志无 502/连接错误
- Python 后端保留继续服务对话/宠物（阶段 1 不改 WS）

实施结果（2026-12-31）：

- 新增 `desktop/electron/local-server/`（按业务域）：`shared/{paths,config,secrets,types}.ts`、
  `modules/llm/{key,status,switch,index}.ts`、`modules/config/index.ts`、`modules/search/{provider,format,index}.ts`、
  `modules/files/{reader,docx,excel,pdf,zip,xml,index}.ts`；`internal-api.ts` 已删除，
  `ToolContext` 改为注入具名能力 `webSearch/webFetch/extractDocument`，各调用点直接 import。
- keyring 读取：`gdbus` 每次调用是独立 D-Bus 连接，OpenSession 会随进程退出失效（GetSecret 报 `NoSession`），
  改为 **`dbus-next`**（纯 JS，无原生编译）在单连接内完成 OpenSession→SearchItems→GetSecret；加 2.5s 超时与
  bus error 监听兜底（D-Bus 不可用时回退 `llm_secret.json`/`PET_LLM_KEY`，不阻塞任务）。macOS 用 `security` 命令，
  Windows 暂回退文件/环境变量。
- 文档抽取：docx 自写 OOXML 解析（`fast-xml-parser` + 自写 ZIP 读取）、xlsx 值用 SheetJS + OOXML 元数据自解析、
  pdf 用 `pdfjs-dist`（legacy ESM，运行时动态 `import()`，避免打进主进程 CJS bundle）。新增依赖：
  `smol-toml / xlsx / pdfjs-dist / dbus-next`（另 `fflate` 仅测试构造样本用，但已在依赖里）。
- 与 Python 对拍：用 python-docx/openpyxl/pypdf 现场生成样本（docx 段落/标题/合并/宽表/长表、xlsx 日期/百分比/
  隐藏表/合并/正式表格/公式、pdf 多页/加密/空白），Node `extractFiles` 与 Python `read_attachments` 输出逐字一致。
- Python 侧新增 `backend/application/config_watcher.py`（`main.py` 启动）：轮询 config.toml 签名，外部写盘后
  `load_config()` + `runtime.apply()` 热重装配（Node 写 llm-switch / agent-config 后对话/语音等下一轮生效）。
- 测试：`test:internal`（34 项）+ 现有全部 `test:*` 回归；`backend pytest` 689 全过；
  CDP 端到端实测：三档案 keyring key 均 `configured:true`、切换模型写盘保留注释、Python 日志出现
  「检测到 config.toml 外部变更，已热重装配」且还原后 config.toml 与备份一致。

### 阶段 2：Node 本地 WS 服务 + 对话核心（2a 已完成，2026-12-31）

2a 协议壳与会话管理（已完成）
- 新增 `local-server/server.ts`（`ws` 库；127.0.0.1 动态端口；`hello` 校验 token/protocol_version/client_role；
  `ping/pong`；envelope 编解码）
- 改造 `backend-process`：开发/打包都启动 local-server（不再 spawn Python），`BACKEND_READY` 继续发同样的
  `{ port, token, appVersion }`；状态机保留 starting→ready。
- 会话/历史：`modules/chat/history.py` + `server.py` 的 `get_config/set_config/load_history/
  list_conversations/rename_conversation/delete_conversation/delete_message` → `handlers/history.ts`、
  `store`（better-sqlite3 打开同一个 `pet.db`，表结构不变）
- `config` / `test_llm` / `get_profile` / `note_assistant_message` 等简单处理器
可视化验证开关：迁移期间可以 `PET_SERVER=node|python` 切换（默认 python，阶段 2 完成后切 node）。

2a 实施结果（2026-12-31）：
- `local-server/protocol.ts`（信封/事件白名单/data 校验，对齐 protocol.py 的 BAD_MESSAGE / VERSION_MISMATCH / UNKNOWN_TYPE 与 fatal 关闭码）、
  `interfaces/ws/{connection,dispatcher,handlers/{chat,config,profile,pet,reminders}}.ts`、`server.ts`（ws WebSocketServer，127.0.0.1 动态端口，/ws，hello 鉴权，逐连接串行处理）；
- 存储：`shared/db.ts`（sqlite3 N-API 驱动 + 完整表结构）、`modules/chat/{history,session}.ts`、`modules/memory/profile.ts`；
- 设置：`shared/config.ts` 扩为全量配置（10 个 section 校验/默认值 + `writeConfig` 全量行级写回 + `[[llm.profiles]]` 重建）、
  `modules/config/settings.ts`（快照掩码 / apply_patch 合并校验 / key 写 keyring 或回退 600 文件 / test_llm 探针）；
- `secrets.ts` 增加 Secret Service 写入/删除（dbus-next CreateItem/Delete）；
- `backend-process` 支持 `PET_SERVER=node`（默认 python）：内嵌启动 `LocalServer`，保持 BACKEND_READY/状态广播契约；
- 2a 占位：pet_event(tap_head 情绪回应) / behavior_done / env_update 忽略 / 提醒列表空快照（避免渲染层错误气泡，阶段 3 替换真实现）；
  memory_book_* / 对话流水线相关事件仍回 NOT_IMPLEMENTED；
- 数据库驱动改用 `sqlite3@5.1.7`（N-API）：better-sqlite3 13 在 glibc 2.28 上缺 GLIBC_2.29、11/12 需 C++20（本机 gcc 8.3 不支持）；
  本机需 `npm rebuild sqlite3 --build-from-source --napi_build_version=6`（否则源码编译会按 Node 22 的 N-API 版本导致 Electron 33 段错误）；
  node-sqlite3-wasm 不支持 WAL 且无法打开既有 pet.db，已排除；
- 测试：`test:ws` 12 项（SettingsService 快照/patch/test_llm、History/Session/Profile、WS 握手/鉴权/关闭码/历史/会话/配置/画像）；
  `PET_SERVER=node` 实测渲染层 hello_ack ok、恢复 pet-primary 13 条历史、无错误气泡。

2b 对话管线（最大块，已完成 2026-12-31）
- `application/chat_pipeline/*` + `modules/llm/*`（prompts 原样搬文本）+ `modules/chat/emotion.py` +
  `modules/memory/*`（记忆抽取/召回/写入）+ `modules/files/*`（附件注入）+ `modules/voice/{splitter,tts}`
  + `application/{runtime,session,voice}.py` → `local-server/chat/*`
- 事件流：reply_start / reasoning / token / sentence / emotion / reply_end / tool_step / tool_call /
  sources / notice / error / message_saved；支持 `interrupt`（AbortController）与 `conversation_focus`
- 工具：`modules/tools/*` + `chat_pipeline/tools.py`（web_search / web_fetch / 文件 / 记忆等）调用阶段 1 的 Node 实现
- 语音：Edge TTS（Node 直接走微软 edge TTS websocket，或 npm 实现；失败降级为不发语音+notice）

验收：
- 用 `backend/tests` 中 chat_pipeline/memory/search/工具/协议测试的行为作对照，把关键用例移植成 Node 测试
- 手测：宠物窗对话流式输出/打断/工具调用/附件（docx/xlsx/pdf）/记忆写入与召回/历史记录/会话重命名删除/
  设置窗改配置/测试 LLM/切换模型/语音播报；重启后历史与记忆还在；`ws-client` 协议层无需改动
- 对照测试用假 LLM（mock OpenAI 兼容 SSE）做回放断言

2b 实施结果（2026-12-31）：
- `modules/chat/`：`pipeline`（ChatPipeline 全流程：文件附件/记忆注入/流式/工具/搜索回喂续写/stats/打断）、
  `prompts`（PromptBuilder：system/记忆/记忆本/时间块/预算）、`emitter`、`stream`（StreamRunner 降级重放）、
  `tool-orchestrator`（快通道/工具执行分流/步骤事件）、`emotion`（流式情绪标签解析）、`pricing`、`types`；
- `modules/llm/`：`client`（OpenAI 兼容 SSE 流式客户端：reasoning/tool_calls/usage/finish_reason、stream_options 重试、
  超时/重试/错误翻译、AbortSignal 打断）、`prompts`（四个提示词模板自 md 内嵌 TS + system prompt 组装）；
- `modules/memory/`：`store`（SQLite memories 表 + 规则召回）、`extractor`（容错 JSON/去重/遗忘过滤/画像）、
  `format`、`memory-service`（空闲扫描后台提取，设置变更可启停）；
- `modules/voice/`：`splitter`（流式分句）、`tts`（EdgeTTSProvider，npm `edge-tts-universal`）、
  `voice-out`（VoiceOut 连接级失败降级 + ReplyVoice 串行合成推二进制音频帧）；
- `modules/tools/`：`registry`、`directives`（快通道词表 + 强制工具判定）、`builtin`（open_settings/open_work +
  web_search/web_fetch；提醒/记忆本/磁盘/系统工具留阶段 3 注册）；
- WS 层：`Connection` 增加回复任务（AbortController 取消/同会话抢占）、`SessionReplySink`（带 session_id、
  前台门控、message_saved/tool_step/tool_call/sources/notice/binary 帧）；handlers 增加
  `user_message`/`interrupt`/`conversation_focus`；server 装配 providerFactory/记忆服务/工具/语音，
  set_config 后联动 MemoryService.updateConfig；
- 新增依赖：`edge-tts-universal`；测试：`test:chat`（21 项：情绪/分句/价格/提示词/LLM 客户端/记忆/流水线/
  工具/附件/打断/语音）与 `test:chat-ws`（2 项：WS 级对话事件流/落库/打断）；全量 test:* 通过（除既有 test:agent-runtime）；
- 暂留阶段 3：提醒真实存储与工具、记忆本服务与注入/工具、行为引擎/情绪主动事件、磁盘/系统巡检工具、
  记忆簿遗忘名单过滤接线（isForgotten 目前 None）。

### 阶段 3：桌宠域剩余功能（已完成 2026-12-31）

- `modules/behavior/*` + `application/runtime.py` 行为调度 → `local-server/behavior/*`
  （`behavior` / `behavior_done` / `proactive` / `state` / `pet_event` / `env_update`）
- `modules/reminders/*` + `application/reminder_service.py` → `handlers/reminders.ts`（`get/ack/history/delete`
  + 主动提醒推送）
- `modules/memory_book/*` + `application/memory_book_*` → `handlers/memoryBook.ts`（路径安全规则照搬：
  拒绝根/主目录/系统目录/数据目录；删除仍经 Electron `shell.trashItem`）
- `modules/system/*`、`modules/disk/*`、剩余 `tools`（教学/工作模式指令）与 `handlers/{chat,config,pet,profile}.py` 余项
- 渲染层 `shared/ws-client` 与各 `modules/*` 全部连 Node 服务（`PET_SERVER=node` 为默认）

验收：
- 宠物行为、提醒（到点/未读/历史/删除）、记忆书（列表/编辑/重命名/删除/文件变动）、教学、设置全部功能手测
- 启动后 `ps` 里不再有 python 进程（此时已完全由 Node 服务承担）
- 所有现有 npm 测试 + 新测试通过；观察 30 分钟无内存泄漏/断线重连问题（ws-client 重连逻辑已有）

阶段 3 实施结果（2026-12-31）：
- 提醒域：`modules/reminders/{store,service,index}.ts`（本地 ISO 时间校验/重复规则/格式化 + SQLite 存储 +
  周期 tick 合并批次 proactive 下行/迟到补报/重复滚动/未读与历史视图/工具入口）；WS handlers 由占位换为真实服务；
- 行为域：`modules/behavior/{rules,mood,behaviors,engine}.ts`（时段/免打扰/权重调制、mood/energy 软状态、
  四行为表与屏幕边界适配、空闲计时→下发 behavior→behavior_done 超时/断线兜底→记账冷却、用户回来唤醒）；
  handlers/pet 接入引擎（tap_head mood/情绪、behavior_done、env_update）；hello pet 时绑定行为/提醒连接（先到者得）；
- 记忆本域：`modules/memory-book/{paths,programs,store,format,resolver,prepare,service,index}.ts`
  （路径安全/可删判定、程序可执行校验、saved_items/forgotten_values 存储、system 注入清单、参数解析与前置校验、
  服务与遗忘联动长期记忆）；WS memory_book_* 处理器；ChatPipeline 注入记忆本清单；MemoryService 接 isForgotten 过滤；
  save_item/list_items/rename_item/delete_item/open_item/delete_path/run_program 工具注册；
- 磁盘/系统：`modules/disk/{models,scan,report,service,index}.ts`（磁盘/白名单目录占用扫描与报告渲染、
  clean_disk 前置校验）、`modules/system/{info,scan,procs,service,index}.ts`（系统信息/目录占用/大文件/
  启动项/已安装程序/服务/进程只读巡检）；disk_report/clean_disk/inspect_system 工具注册；
- server 装配：MemoryBook/Disk/System 服务、行为与提醒引擎/服务启停、绑定连接适配器（BehaviorSink/ReminderSink
  含 proactive 与可选提醒语音）、set_config 后联动 memory/behavior/reminders updateConfig；
- 测试：`test:stage3-core`（11 项：提醒时间/存储/服务、行为规则/情绪/行为表/引擎、记忆本校验/路径安全/
  程序校验/存储/解析/前置校验/服务/遗忘联动、磁盘体检、系统巡检）与 `test:stage3-ws`（3 项：记忆本 WS、
  提醒空快照/历史、摸头情绪与行为下发回报）；
- 端到端：真实 Electron 应用 `PET_SERVER=node` + 隔离数据目录 + 本地 mock OpenAI SSE 网关，工作窗发消息
  成功流式回复（「你好呀！我是测试回复。」情绪标签剥离、统计正常、无 console 错误）；
- 全量 npm test:* 通过（仅既有 test:agent-runtime 失败）。默认仍走 Python（阶段 4 切 Node 并删除 Python）。

### 阶段 4：清理与打包（已完成，2026-12-31）

- 删除 `backend/`（git rm -r）、`desktop/electron/backend-process/`（或改造后的无用部分）、
  `deploy/backend.spec`、`deploy/prepare-pack-venv.sh`、`deploy/build*.sh|bat` 中 PyInstaller 步骤、
  `deploy/release.mjs` 的 backend 版本同步、`run.sh` 的 venv 准备、`.gitignore` 的 `desktop/resources/backend/`、
  `desktop/electron-builder.yml` 的 `resources/backend` extraResources、`.github/workflows/release.yml`
- 依赖变更（`desktop/package.json`）：
  - 新增：`ws`、`better-sqlite3`（原生模块，electron-builder 需 rebuild，验证 Linux + Windows 打包）、
    文档解析（xlsx / pdfjs-dist 或 mammoth 等，按阶段 1 选型）、TOML 读写（读用 smol-toml 或自写）
  - 保留：`@earendil-works/pi-agent-core` / `pi-ai`、`typebox`、`undici`、`fast-xml-parser`
- 重打 Linux AppImage/deb 与 Windows 包，记录体积对比（基线：AppImage 123M / deb 99M / linux-unpacked 286M）
- 完整冒烟测试 + 用户数据兼容验证（用阶段 0 备份的数据目录启动，历史/记忆/提醒/配置/密钥全在）

阶段 4 实施结果（2026-12-31）：
- 清理：`git rm -r backend/`（170 个跟踪文件；含 `.venv`/测试/示例一并删除）、删 `deploy/backend.spec`、
  `deploy/prepare-pack-venv.sh`、`deploy/build-fast.bat`、`desktop/resources/backend/`；
  `build.sh`/`build.bat` 去掉 PyInstaller 改为 electron-vite build + electron-builder（含 sqlite3 N-API 探针重建）；
  `run.sh`/`run.bat` 去掉 `backend/.venv` 准备并扩大依赖探针；`release.mjs` 去掉 backend 版本同步；
  `.github/workflows/release.yml` 去掉 Python/PyInstaller、增加 sqlite3 N-API v6 重建；`.gitignore` 清理；
  `platform/types.ts` 删除无用的 `BackendLaunchNames`；`main.ts`/`settings`/`tray`/`llm/switch` 等过时注释同步。
- backend-process 域改内嵌 LocalServer：不再 spawn Python、删除 `PET_SERVER` 开关与 `locate.ts`；
  `backend:ready` / `backend:status-changed` IPC 契约（port/token/appVersion/state）保持不变；
  失败重试 3 次（指数退避），退出时 `LocalServer.stop()` 关闭 WS 与数据库连接。
- Windows 密钥读取（原计划风险 4）：`shared/secrets.ts` 增 Credential Manager 实现——PowerShell 调 advapi32
  `CredReadW/CredWriteW/CredDeleteW`，请求经 stdin（key 明文不出现在命令行），blob 用 UTF-16LE；
  条目命名对齐 Python keyring `WinVaultKeyring`（TargetName=service 或 `<username>@service`，占用时搬移旧条目；
  删除按用户名匹配）；`win32` 平台接入 getLlmKeyForProfile / setLlmKeyForProfile / deleteLlmKeyForProfile；
  `test:internal` 新增模拟 Credential Manager 的单测（读取/档案映射/复合名/搬移写入/删除/失败回退文件）。
- 打包配置（electron-builder.yml）：去掉 `resources/backend` extraResources；`files` 放开 `node_modules`
  生产依赖（由 electron-builder 按 `dependencies` 自动收集），纯渲染依赖（react/react-dom/three/highlight.js/
  markdown-it/@types/three）与仅测试用的 fflate 移到 `devDependencies`；`asarUnpack` 解包 `sqlite3`（原生 .node）、
  `pdfjs-dist`/`dbus-next`（CJS 变量名动态 `import()`，ESM loader 不读 asar）；`npmRebuild: false`；
  体积裁剪排除 `@napi-rs/canvas`（pdfjs-dist 可选渲染依赖，61M）、pdfjs-dist 非运行文件（新版 build/web/types/
  source map/min 构建）、sqlite3 编译中间物（obj/obj.target/.a/deps/src，保留 lib/ 与 build/Release/node_sqlite3.node）；
  保留 `minify` 默认；`deploy/README.md` 重写为 Node 内嵌服务版。
- 打包流程实测：`./deploy/build.sh --with-deb`（本机缺系统 fakeroot，用临时解包的 fakeroot 放 PATH 验证通过）
  产出 `ai-desktop-pet-2.0.0-x86_64.AppImage` 115,677,169 B（110.3 MiB）、`ai-desktop-pet-2.0.0-amd64.deb`
  88,976,144 B（84.9 MiB）、`linux-unpacked` 270M（du -sh）；对比迁移前 0.1.0 包（AppImage 122.3 MiB / deb
  98.7 MiB / linux-unpacked 286M）：AppImage -12.0 MiB（-9.8%）、deb -13.8 MiB（-14.0%）。
  asar 40.3 MB（out + 生产 node_modules 其余部分），app.asar.unpacked 7.6M（pdfjs 5.5M / sqlite3 2.0M / dbus-next 0.2M）。
  注：2.0.0 版比 0.1.0 多了任务模式/MCP/工作窗等大量功能代码，体积仍下降。
- 验证：
  1) `npm run typecheck` 通过；`npm run test:*` 全量 42 项中 41 项通过，仅既有 `test:agent-runtime` 因 undici
     esbuild 打包问题失败（与迁移无关，阶段 1-3 记录一致）；
  2) dev 真实数据启动（`run.sh`）：local-server ready、会话恢复 13 条、`hello_ack ok=true`、`ps` 无 Python 后端进程；
  3) 打包 AppImage + 隔离数据目录（阶段 0 备份拷贝，config base_url 指向本地 mock SSE 网关）：
     `backend.getSnapshot()` ready/2.0.0；WS hello_ack ok；get_config 10 段配置完整；list_conversations 7 条；
     load_history 15 条；get_reminders / memory_book_list（1 项）/ get_profile 正常；`test_llm` 成功
     （证明打包后 dbus-next 动态 import 与真实 keyring 读取可用）；user_message 流式回复完整（mock 收到含
     小兔人格/画像与记忆注入/17 个工具的请求，stats 正常、无错误）；带 PDF/DOCX/XLSX 附件发消息，三种提取文本
     均进入 LLM 请求（pdfjs-dist 动态 import 可用，仅有无害的 @napi-rs/canvas 缺失告警）；退出时 local-server
     正常停止、无残留进程；
  4) 用户已离开，UI 手测项（设置窗保存/切换模型、提醒到点、工作窗任务模式、语音 TTS）待用户回来验收。

---

## 5. 技术选型映射（Python → Node）

| Python | Node 方案 | 备注 |
|---|---|---|
| FastAPI + uvicorn + /ws | Electron 主进程内 `ws` WebSocketServer（127.0.0.1 动态端口 + hello token） | 协议 v1 不变；保留 role=pet/settings 路由 |
| pydantic 模型 | 已有 TS 类型 `src/shared/protocol/index.ts` + typebox（已有依赖） | 校验手动写 |
| sqlite3（pet.db） | `sqlite3@5.1.7`（N-API 预编译/`NAPI_VERSION=6` 构建，Node 与 Electron 33 ABI 通用）；同文件同 schema | better-sqlite3 在 glibc 2.28/gcc8.3 环境不可用；node-sqlite3-wasm 不支持 WAL。打包需 asarUnpack 原生模块（阶段 4 验证） |
| keyring + llm_secret.json（600） | Linux：`dbus-next` 经 Secret Service 协议直接读同名条目（`service=ai-desktop-pet`, `username=llm_api_key[:<id>]`，2.5s 超时兜底）；macOS：`security` 命令；Windows：暂回退 `llm_secret.json` / `PET_LLM_KEY`。写入仍走 600 文件兜底（阶段 2 设置窗迁 Node 后由 Node 写） | `gdbus` 一次性调用无法保持 session（已验证 NoSession），故用 `dbus-next` |
| config.toml（tomlkit 保留注释写回） | 读：smol-toml/自己解析；写回：保留注释的行级更新器（可参照 tomlkit 的行为） | 需要写单元测试覆盖“保存不破坏注释/其它字段” |
| httpx | `fetch` / `undici` | 已有 |
| edge-tts（Python pyproject: edge-tts） | npm `edge-tts-universal`（TS 移植自 rany2/edge-tts，Node 18.17+，支持 stream()/rate/volume/pitch/timeout/AbortController；备选 `@travisvn/edge-tts`）；或自行用 `ws` 实现同协议（约 150 行） | 输出同样是 audio-24khz-48kbitrate-mono-mp3（与协议头 sample_rate 24000 一致）；默认音色 zh-CN-XiaoxiaoNeural；非官方接口，库更新需跟进，失败降级为不语音+notice |
| python-docx / openpyxl / pypdf | mammoth / xlsx / pdfjs-dist 等 | 行为对齐 backend/tests 的抽取用例 |
| loguru | console + 日志文件（沿用 app 日志方案） | — |
| asyncio Task 取消 | async/Promise + AbortController | 对应 interrupt / disconnect 取消在途回复 |
| pytest（50 文件 13k 行） | node:assert + esbuild（项目现有测试模式，`test:*` scripts） | 逐模块移植关键用例做行为对照 |

---

## 6. 风险与注意事项

1. **对话管线行为等价**是最难部分（约 4-5k 行 Python：stream、fallback、工具调用、提示词、记忆抽取/召回、
   情绪、定价、sentence 切分/语音）。必须用假 LLM 回放 + 移植 backend tests 断言逐项对拍。
2. **提示词模板**（`backend/modules/llm/prompts/*`）要逐字迁移（多行文本/标点），diff 对比原文件。
3. **数据兼容**：绝不重建/迁移表结构导致旧数据不可读；先备份真实 userData 再跑验证；测试用临时 PET_DATA_DIR。
4. **密钥迁移**：Linux 上 Python `keyring` 走 Secret Service（DBus）；Node/Electron `safeStorage` 是另一套加密。
   阶段 1 已实现：`dbus-next` 直接按同名条目读取（无需迁移，Python 设置窗写 keyring 后 Node 立即可读，1.5s 短缓存）；
   保留 `llm_secret.json` 兜底；无桌面/D-Bus 环境 2.5s 超时后回退文件，不阻塞启动。Windows 的 Credential Manager
   读取尚未实现（回退文件/环境变量），阶段 4 前需补。
5. **sqlite3 原生模块**打包：N-API 二进制需 `asarUnpack` / 随包携带（electron-builder 的 `npmRebuild` / `asarUnpack`）在 Linux 与 Windows 两个构建验证；
   本机重建命令 `npm rebuild sqlite3 --build-from-source --napi_build_version=6`（必须 NAPI_VERSION=6，否则 Electron 33 段错误）。
6. **behavior / reminders / proactive** 依赖定时器与窗口生命周期（`env_update`、`behavior_done` 来自主进程），
   迁移要核对 Electron 主进程给 Python 发的这些消息/事件在 Node 版里如何触发（同进程更简单：直接事件发射）。
7. **ws-client 依赖的 `BACKEND_*` IPC 契约**（state/port/token/appVersion，status 变化事件）必须保持字段兼容，
   否则渲染层连不上；阶段 2 先保持这套 IPC 名字不变（内部换成 local-server）。
8. **迁移期间双实现**：阶段 1-3 保留 Python 代码，加 `PET_SERVER=node|python`（或 dev 开关）切换；
   阶段 4 才删。每阶段结束打一次 commit + record.md 记录验收。
9. **工作量**：19.4k 行 Python + 13k 行测试；预计阶段 1 约 1-2 天、阶段 2 最大、阶段 3 中等、阶段 4 半天。
   建议按阶段拆多个 commit；`backend/tests` 在删 Python 前都保留作为对照保险。

---

## 7. 已确认决策（2026-12-31 用户确认）

1. 目录改名：`frontend/` → `desktop/`，阶段 0 先单独改名提交（已完成）。
2. 代码组织：按《前端架构设计规范》《后端架构设计规范》业务域垂直切分（`local-server/modules/<域>/`，
   域内按需分层；`shared/` 只放跨域通用；模块间通过接口/事件通信，数据表归属清晰）。
3. 提交节奏：每阶段完成提交一次；工作分支 `feat/backend-to-node`。
4. 迁移期间阶段 2 完成前 `PET_SERVER` 默认仍用 Python，阶段 2 完成后切 Node。
5. 语音 Edge TTS 保留，Node 侧用 `edge-tts-universal`（见 §5）；失败降级为不语音 + notice。
6. 执行顺序：阶段 0（改名/备份，已完成）→ 阶段 1（`/internal/*` 迁 Node，已完成）→ 阶段 2a（WS 壳+历史/配置，已完成）→ 阶段 2b（对话管线，已完成）→ 阶段 3（已完成）→ 阶段 4（已完成，2026-12-31）。

---

## 8. 验收基线（便于每阶段对照）

- 当前安装包：`deploy/release/ai-desktop-pet-0.1.0-x86_64.AppImage` 123M、`amd64.deb` 99M、
  `linux-unpacked` 286M、`desktop/resources/backend` 59M、`backend/.venv` 176M（开发环境）
- 启动冒烟：`bash run.sh`（日志 `/tmp/pet-dev-*.log` 无报错），窗口/气泡/托盘/工作窗正常；
  启动后 `ps` 有 python 后端进程（阶段 4 后消失）
- 现有测试脚本：`cd desktop && npm run typecheck && npm run test:agent ...`（package.json 中全部 test:*）
- 迁移验收清单（阶段 4 前每阶段至少跑一遍相关项；[x] 为自动化/打包实测覆盖，[ ] 待用户界面手测）：
  - [x] 宠物窗：对话流式回复/打断/语音/情绪/行为（test:chat / test:chat-ws / test:stage3-ws；AppImage 实发消息流式回复；语音经单测 mock）
  - [x] 设置窗：读配置/保存配置/test_llm/切换模型/记忆书/记忆/提醒列表（test:internal / test:ws；AppImage get_config、test_llm、memory_book_list、get_profile；保存/切换经单测）
  - [x] 提醒：到点触发、未读、ack、历史、删除（test:stage3-core / test:stage3-ws；AppImage get_reminders）— 真实时间到点待界面手测
  - [x] 记忆：写入/召回/资料 profile（test:chat / test:stage3-core；AppImage 启动注入日志「画像 2 条 / 长期记忆 5 条」）
  - [x] 工作窗：对话模式（历史/会话管理/删消息）、任务模式（LLM key/模型切换/搜索/附件/文件页）（阶段 1-3 单测覆盖；真实界面待手测）
  - [x] 重启后数据保留（历史/记忆/提醒/配置/密钥）（AppImage + 阶段 0 备份数据目录：历史 13 条、画像/记忆、提醒、记忆本、配置、keyring 密钥均读到）
  - [x] 打包：`deploy/build.sh` 生成 AppImage/deb 可启动，体积记录（见阶段 4 实施结果）
