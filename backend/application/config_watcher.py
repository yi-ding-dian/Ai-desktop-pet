"""config.toml 外部变更监听（2026-12-31，阶段 1 过渡方案）。

主进程（Node local-server）直接写回 config.toml（切换模型/档案、默认工作区、思考强度）后，
Python 后端不再经过内部端点，因此需要感知文件变化并对运行时热重装配：

- 轮询 config.toml 的 (mtime_ns, size) 签名；变化则 ``load_config()`` → ``runtime.apply(config)``，
  对话 / 语音 / 行为 / 记忆 / 提醒运行时下一轮生效；
- 幂等：设置窗经 WS ``set_config`` 保存时 Python 自己已 apply 一次，监听器再 apply 一次结果相同；
- 解析失败（文件损坏/写了一半）记录 warning 并保留上次运行时配置，等文件再次变化时重试；
- 阶段 4 删除 Python 后端后随该包一起移除。
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from loguru import logger

from backend.application.runtime import Runtime
from backend.shared.config import load_config
from backend.shared.paths import get_config_path

DEFAULT_INTERVAL_SECONDS = 1.0


class ConfigWatcher:
    """轮询 config.toml 签名并在变化时热重装配 Runtime。"""

    def __init__(
        self,
        runtime: Runtime,
        *,
        path: Path | None = None,
        interval: float = DEFAULT_INTERVAL_SECONDS,
    ) -> None:
        self._runtime = runtime
        self._path = path
        self._interval = max(0.1, float(interval))
        self._task: asyncio.Task[None] | None = None
        self._last_signature: tuple[int, int] | None = None

    def _config_path(self) -> Path:
        return self._path or get_config_path()

    def _signature(self) -> tuple[int, int] | None:
        try:
            stat = self._config_path().stat()
            return (stat.st_mtime_ns, stat.st_size)
        except OSError:
            return None

    def prime(self) -> None:
        """记录当前文件签名（启动基线，避免把启动前的写入重复当变更）。"""
        self._last_signature = self._signature()

    def start(self) -> None:
        """启动后台轮询任务（幂等）。"""
        if self._task is not None and not self._task.done():
            return
        self.prime()
        self._task = asyncio.create_task(self._loop(), name="config-watcher")

    async def stop(self) -> None:
        task = self._task
        self._task = None
        if task is None:
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    async def _loop(self) -> None:
        while True:
            await asyncio.sleep(self._interval)
            try:
                await self.check_once()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - 监听异常不拖垮后端
                logger.exception("config.toml 变更监听异常（已跳过本轮）")

    async def check_once(self) -> bool:
        """检查一次文件签名；变化且配置合法时应用并返回 True。"""
        sig = self._signature()
        if sig is None or sig == self._last_signature:
            return False
        path = self._config_path()
        try:
            config = load_config(path)
        except Exception as exc:  # noqa: BLE001 - 配置损坏保留旧运行时配置
            self._last_signature = sig
            logger.warning("config.toml 外部变更解析失败（保留当前运行时配置）：{}", exc)
            return False
        self._last_signature = sig
        await self._runtime.apply(config)
        logger.info(
            "检测到 config.toml 外部变更，已热重装配：llm.model={} profile={}",
            config.llm.model,
            config.llm.active_profile,
        )
        return True
