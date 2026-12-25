"""对话模式费用估算与模型上下文窗口（2026-12-25）。

规则移植自 Electron 任务模式 ``frontend/electron/agent/pricing.ts``：

- 高峰 = UTC 周一至周五 01:00–04:00、06:00–10:00（= 北京时间 09:00–12:00、14:00–18:00）；
- 其余时段与周末按高峰价 50%；
- 单位：元 / 百万 token；未知模型不估算（``price_for_model`` 返回 None）。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone


@dataclass(frozen=True)
class TokenPrice:
    """高峰期单价（元 / 百万 token）。"""

    input: float
    cache_read: float
    output: float


_FLASH = TokenPrice(input=2.0, cache_read=0.04, output=8.0)
_PRO = TokenPrice(input=9.0, cache_read=0.3, output=27.0)

#: 模型 id → 高峰期单价（旧名官方仍按 Flash 档计费）
_MODEL_PRICES: dict[str, TokenPrice] = {
    "deepseek-flash": _FLASH,
    "deepseek-v4-flash": _FLASH,
    "deepseek-v4-flash-vision-exp": _FLASH,
    "deepseek-chat": _FLASH,
    "deepseek-reasoner": _FLASH,
    "deepseek-v4-pro": _PRO,
}

#: 模型 id → 上下文窗口（token；0 = 未知，不显示上下文占用）
_MODEL_CONTEXT_WINDOWS: dict[str, int] = {
    "deepseek-flash": 1_000_000,
    "deepseek-v4-pro": 1_000_000,
}


def price_for_model(model_id: str) -> TokenPrice | None:
    return _MODEL_PRICES.get((model_id or "").strip().lower())


def context_window_for_model(model_id: str) -> int:
    return _MODEL_CONTEXT_WINDOWS.get((model_id or "").strip().lower(), 0)


def is_peak_time(at: datetime | None = None) -> bool:
    """是否高峰时段（按 UTC 判断，与任务模式一致；法定节假日不单独处理）。"""
    moment = at or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    moment = moment.astimezone(timezone.utc)
    if moment.weekday() >= 5:
        return False
    minutes = moment.hour * 60 + moment.minute
    return (60 <= minutes < 240) or (360 <= minutes < 600)


def estimate_cost(
    price: TokenPrice,
    *,
    input: int,
    cache_read: int,
    output: int,
    at: datetime | None = None,
) -> float:
    """估算一次模型调用的费用（人民币元）。"""
    factor = (1.0 if is_peak_time(at) else 0.5) / 1_000_000
    return (
        max(0, input) * price.input
        + max(0, cache_read) * price.cache_read
        + max(0, output) * price.output
    ) * factor
