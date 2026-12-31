# 工作窗（work）模块地图

```
src/work/
├── main.tsx / WorkApp.tsx / WorkBadgeApp.tsx / work.css  # 入口与窗口壳
├── conversation/   # 对话消息流、Composer、导航、会话管理/浏览器标签/滚动
├── task/           # 任务页（TaskPanel 入口；hooks/ components/ list/ new-task/ input/ agent-flow/ trace/ model-status/）
├── files/          # 文件标签（components/ hooks/ lib/ preview/）
├── input/          # 聊天输入条
├── state/          # 工作窗状态 store 与 request-id
├── shared/         # 跨标签共享（work-bridge、上下文条、路径/时间工具等）
└── styles/         # 工作窗样式（按域拆分）
```
