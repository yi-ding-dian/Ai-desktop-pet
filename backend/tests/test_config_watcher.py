"""config.toml 外部变更监听单测（2026-12-31，阶段 1）。"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from backend.application.config_watcher import ConfigWatcher
from backend.shared.config import DEFAULT_CONFIG_TEMPLATE, load_config


class FakeRuntime:
    def __init__(self) -> None:
        self.applied: list[object] = []

    async def apply(self, config: object) -> None:
        self.applied.append(config)


@pytest.fixture
def config_path(tmp_path: Path) -> Path:
    path = tmp_path / "config.toml"
    path.write_text(DEFAULT_CONFIG_TEMPLATE, encoding="utf-8")
    return path


def test_no_change_does_not_apply(config_path: Path) -> None:
    import asyncio

    runtime = FakeRuntime()
    watcher = ConfigWatcher(runtime, path=config_path, interval=0.05)
    watcher.prime()
    assert asyncio.run(watcher.check_once()) is False
    assert runtime.applied == []


def test_external_change_applies_new_config(config_path: Path) -> None:
    import asyncio

    runtime = FakeRuntime()
    watcher = ConfigWatcher(runtime, path=config_path, interval=0.05)
    watcher.prime()

    text = config_path.read_text(encoding="utf-8").replace(
        'thinking_level = "high"', 'thinking_level = "max"'
    )
    config_path.write_text(text, encoding="utf-8")
    # 确保签名变化（某些文件系统 mtime 粒度较粗）
    stat = config_path.stat()
    os.utime(config_path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))

    assert asyncio.run(watcher.check_once()) is True
    assert len(runtime.applied) == 1
    applied = runtime.applied[0]
    assert getattr(applied, "agent").thinking_level == "max"  # type: ignore[union-attr]
    # 再次检查不重复 apply
    assert asyncio.run(watcher.check_once()) is False
    assert len(runtime.applied) == 1


def test_corrupt_config_keeps_runtime_and_waits_for_fix(config_path: Path) -> None:
    import asyncio

    runtime = FakeRuntime()
    watcher = ConfigWatcher(runtime, path=config_path, interval=0.05)
    watcher.prime()

    config_path.write_text("not = [valid toml", encoding="utf-8")
    assert asyncio.run(watcher.check_once()) is False
    assert runtime.applied == []

    # 修好后再次变化 → 应用
    fixed = DEFAULT_CONFIG_TEMPLATE.replace('model       = "deepseek-flash"', 'model       = "gpt-x"')
    config_path.write_text(fixed, encoding="utf-8")
    stat = config_path.stat()
    os.utime(config_path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 2_000_000))
    assert asyncio.run(watcher.check_once()) is True
    assert len(runtime.applied) == 1
    assert load_config(config_path).llm.model == "gpt-x"


def test_start_stop_loop(config_path: Path) -> None:
    import asyncio

    async def scenario() -> None:
        runtime = FakeRuntime()
        watcher = ConfigWatcher(runtime, path=config_path, interval=0.05)
        watcher.start()
        text = config_path.read_text(encoding="utf-8").replace(
            'thinking_level = "high"', 'thinking_level = "low"'
        )
        config_path.write_text(text, encoding="utf-8")
        stat = config_path.stat()
        os.utime(config_path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 3_000_000))
        for _ in range(40):
            if runtime.applied:
                break
            await asyncio.sleep(0.05)
        await watcher.stop()
        assert len(runtime.applied) == 1

    asyncio.run(scenario())
