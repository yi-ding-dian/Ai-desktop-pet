"""对话模式费用估算与上下文窗口单测（2026-12-25，规则对齐任务模式 pricing.ts）。"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from backend.application.chat_pipeline.pricing import (
    TokenPrice,
    context_window_for_model,
    estimate_cost,
    is_peak_time,
    price_for_model,
)


def test_price_and_context_window_lookup() -> None:
    assert price_for_model("deepseek-flash") == TokenPrice(2.0, 0.04, 8.0)
    assert price_for_model("deepseek-v4-pro") == TokenPrice(9.0, 0.3, 27.0)
    assert price_for_model("DeepSeek-Chat ") == price_for_model("deepseek-flash")
    assert price_for_model("unknown-model") is None
    assert context_window_for_model("deepseek-flash") == 1_000_000
    assert context_window_for_model("unknown-model") == 0


def test_peak_time_and_cost_estimate() -> None:
    # 2026-12-21 是周一
    peak = datetime(2026, 12, 21, 2, 0, tzinfo=timezone.utc)
    off_peak = datetime(2026, 12, 21, 5, 0, tzinfo=timezone.utc)
    weekend = datetime(2026, 12, 19, 2, 0, tzinfo=timezone.utc)
    assert is_peak_time(peak) is True
    assert is_peak_time(off_peak) is False
    assert is_peak_time(weekend) is False

    price = price_for_model("deepseek-flash")
    assert price is not None
    peak_cost = estimate_cost(
        price, input=1_000_000, cache_read=0, output=1_000_000, at=peak
    )
    assert peak_cost == pytest.approx(2.0 + 8.0)
    off_cost = estimate_cost(
        price, input=1_000_000, cache_read=0, output=1_000_000, at=off_peak
    )
    assert off_cost == pytest.approx((2.0 + 8.0) / 2)
    assert estimate_cost(price, input=0, cache_read=0, output=0, at=peak) == 0.0
