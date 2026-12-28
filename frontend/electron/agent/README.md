# 任务模式 agent 模块地图

按领域分目录存放（测试与实现同目录）；根目录只保留对外入口与公共类型。

```
electron/agent/
├── service.ts          # AgentService：任务生命周期/队列/事件接线（对外主入口）
├── types.ts            # 公共类型出口（re-export types/*；外部继续从 './types' 引用）
├── types/              # 按域拆分的纯类型：core / workspace / memory / trace
├── runtime/            # service 抽出的可单测运行时模块
│   ├── active-timer.ts       # 累计执行时长状态机（preparing/running）
│   ├── session-skills.ts     # 任务级技能按需加载/去重/限额
│   ├── reminders-bridge.ts   # 防绕路提醒轨迹 → 注入
│   └── reflection-runner.ts  # 终态后台复盘执行（依赖注入）
├── core/               # 任务运行时内核与规则
│   ├── pi.ts           # pi-agent-core / pi-ai 接入（建 Agent、单次补全、摘要调用）
│   ├── session.ts      # Session 模型、创建/恢复/收尾
│   ├── events.ts       # Agent 事件 → 步骤/用量/轨迹翻译
│   ├── queue.ts        # 并发队列与同工作区互斥
│   ├── compact.ts      # 上下文轻清理与摘要压缩
│   ├── prompt.ts       # 系统提示词、模式说明、评审触发词
│   ├── policy.ts       # 执行模式工具权限策略
│   ├── start-intent.ts # “明确说开始”意图识别
│   └── reminders.ts    # 防绕路提醒状态机
├── memory/             # 长期记忆
│   ├── memory.ts       # 文件式记忆读写/索引
│   ├── skills.ts       # 技能扫描/解析/按需加载
│   └── reflection.ts   # 任务结束自动复盘与记录
├── workspace/          # 工作区与文件读写/操作（安全路径校验）
│   ├── workspace.ts
│   ├── default-workspace.ts
│   ├── workspace-files.ts
│   ├── workspace-file-content.ts
│   └── workspace-file-ops.ts
├── conversation/       # 会话落盘与附件
│   ├── store.ts
│   ├── transcript.ts
│   ├── attachments.ts
│   └── file-extract.ts
├── model/              # 模型配置/状态/计费/内部接口
│   ├── llm-key.ts
│   ├── llm-status.ts
│   ├── pricing.ts
│   ├── internal-api.ts
│   └── model-failure.ts
├── trace/              # 任务轨迹读写
│   └── trace.ts
├── tools/              # 内置 Agent 工具（含各自测试）
└── sandbox/            # bash 沙箱（bwrap/Windows）
```

约定：
- 新增能力优先放进对应域目录；跨域依赖只能通过 `../<域>/<模块>` 显式引用；
- 测试与实现放在同一目录（`*.test.ts`），新增测试记得同步 `package.json` 的 esbuild 脚本路径；
- 根目录 `service.ts` 只做门面/接线，纯逻辑尽量下沉到各域模块（便于离线单测）。
