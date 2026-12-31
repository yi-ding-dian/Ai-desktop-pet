# 窗口域模块地图

```
electron/window/
├── index.ts        # 窗口能力统一接口（业务代码只依赖本文件与 platform/registry）
├── frameless/      # 无边框窗口通用拖动/缩放引擎与纯几何
│   ├── frameless.ts / frameless-geometry.ts / request-bounds.ts
├── platform/       # 平台实现与分发
│   ├── registry.ts / linux.ts / win32.ts / darwin.ts
│   ├── cursor-source.ts / xdotool-cursor-source.ts（穿透光标源）
├── click-through.ts  # 空气让路 · 像素级命中状态机
├── move.ts / move-lock.ts # 缓动移动与移动锁（平台复用）
└── *.test.ts
```
