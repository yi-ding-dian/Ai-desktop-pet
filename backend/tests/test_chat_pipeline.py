"""application/chat_pipeline.py 单测。

覆盖：事件顺序（§7.1）、标签跨片段、多轮历史注入、缺标签容忍（默认 neutral）、
LLM 失败收尾（reply_end + error + idle）、中断收尾（§7.2）、白名单过滤、
state:thinking 先于请求推送。
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from backend.application.chat_pipeline import ChatPipeline
from backend.application.session import SessionManager
from backend.modules.chat.emotion import EmotionPart, EmotionTagParser, TextPart
from backend.modules.llm.openai_compat import OpenAICompatProvider
from backend.modules.llm.provider import Chunk
from backend.shared.errors import LlmError, LlmErrorCode
from fakes import (
    ECHO_CHUNK_SIZE,
    ECHO_REPLY,
    EchoLLMProvider,
    ScriptedProvider,
    split_chunks,
)


class FakeSink:
    """收集事件序列的测试替身（实现 ReplySink 端口）。"""

    def __init__(self) -> None:
        self.events: list[tuple[str, dict[str, Any]]] = []

    async def state(self, state: str) -> None:
        self.events.append(("state", {"state": state}))

    async def reply_start(self, message_id: str) -> None:
        self.events.append(("reply_start", {"message_id": message_id}))

    async def reasoning(self, message_id: str, text: str) -> None:
        self.events.append(("reasoning", {"message_id": message_id, "text": text}))

    async def token(self, message_id: str, text: str) -> None:
        self.events.append(("token", {"message_id": message_id, "text": text}))

    async def emotion(self, message_id: str, emotion: str, intensity: float) -> None:
        self.events.append(
            ("emotion", {"message_id": message_id, "emotion": emotion, "intensity": intensity})
        )

    async def reply_end(
        self,
        message_id: str,
        full_text: str,
        *,
        interrupted: bool = False,
        stats: dict[str, Any] | None = None,
    ) -> None:
        self.events.append(
            (
                "reply_end",
                {
                    "message_id": message_id,
                    "full_text": full_text,
                    "interrupted": interrupted,
                    "stats": stats,
                },
            )
        )

    async def error(self, code: str, message: str) -> None:
        self.events.append(("error", {"code": code, "message": message}))

    async def notice(self, code: str, message: str, level: str = "info") -> None:
        self.events.append(("notice", {"code": code, "message": message, "level": level}))

    def types(self) -> list[str]:
        return [t for t, _ in self.events]

    def data_of(self, msg_type: str) -> list[dict[str, Any]]:
        return [d for t, d in self.events if t == msg_type]


def run_turn(
    provider: Any,
    sessions: SessionManager | None = None,
    *,
    session_id: str = "test",
    user_text: str = "你好",
) -> tuple[FakeSink, SessionManager]:
    """跑一轮对话；传入同一 SessionManager 可跨轮复用会话（多轮测试用）。"""
    sessions = sessions if sessions is not None else SessionManager()
    session = sessions.start(session_id)
    sink = FakeSink()
    pipeline = ChatPipeline(provider=provider)
    asyncio.run(pipeline.run_turn(sink, session=session, user_text=user_text))
    return sink, sessions


# ---------------------------------------------------------------- 正常一轮


def test_event_order_follows_design_sequence() -> None:
    sink, _ = run_turn(ScriptedProvider(["你好呀<emo:happy>！"]))
    types = sink.types()

    assert types[0] == "state"
    assert sink.events[0][1]["state"] == "thinking"
    assert types[1] == "reply_start"
    assert types[-2] == "reply_end"
    assert types[-1] == "state"
    assert sink.events[-1][1]["state"] == "idle"
    # 中间只有流式事件
    assert set(types[2:-2]) <= {"token", "emotion"}


def test_state_thinking_pushed_before_llm_request() -> None:
    """§7.1 前置约束：发请求前必须已推 state:thinking（推理模型思考耗时真实存在）。"""
    sink = FakeSink()
    sessions = SessionManager()
    session = sessions.start("probe")

    class ProbeProvider:
        """在"发起请求"时刻断言 thinking 已推送。"""

        async def stream_chat(self, messages: Any, **opts: Any):
            assert sink.events[0] == ("state", {"state": "thinking"}), "请求发起时 thinking 未推送"
            yield Chunk(text="我在")

    asyncio.run(ChatPipeline(provider=ProbeProvider()).run_turn(
        sink, session=session, user_text="在吗"
    ))
    assert sink.types()[-2:] == ["reply_end", "state"]


def test_tokens_join_to_full_text_without_tag_residue() -> None:
    sink, _ = run_turn(EchoLLMProvider(delay=0.0))
    full = "".join(d["text"] for d in sink.data_of("token"))
    reply_end = sink.data_of("reply_end")[0]

    assert full == reply_end["full_text"]
    assert "<emo" not in full and ">" not in full
    assert reply_end["full_text"] == "你好呀！我是小兔。今天过得怎么样？唔……让我想想。我随时都在这里陪你哦。"


def test_emotion_sequence_and_message_id_consistency() -> None:
    sink, _ = run_turn(EchoLLMProvider(delay=0.0))
    emotions = [d["emotion"] for d in sink.data_of("emotion")]
    assert emotions == ["happy", "thinking", "neutral"]

    reply_ids = {
        d["message_id"]
        for t, d in sink.events
        if t in {"reply_start", "token", "emotion", "reply_end"}
    }
    assert len(reply_ids) == 1


def test_emotion_events_interleaved_in_order() -> None:
    """情绪事件必须按出现顺序穿插在 token 流中间（顺序保真）。"""
    sink, _ = run_turn(EchoLLMProvider(delay=0.0))
    flow = [t for t, _ in sink.events if t in {"token", "emotion"}]
    first_emotion = flow.index("emotion")
    assert flow[first_emotion] == "emotion"
    assert "token" in flow[first_emotion + 1 :]  # 情绪之后仍有 token（不是全部堆在末尾）


# ---------------------------------------------------------------- 标签缺失容忍


def test_missing_emotion_tags_defaults_to_neutral() -> None:
    """模型不输出标签时：不报错，补一个显式 neutral（默认情绪）。"""
    sink, _ = run_turn(ScriptedProvider(["你好呀", "，我是小兔。"]))
    emotions = [d["emotion"] for d in sink.data_of("emotion")]
    assert emotions == ["neutral"]
    assert sink.data_of("reply_end")[0]["full_text"] == "你好呀，我是小兔。"


def test_neutral_not_appended_when_tags_present() -> None:
    sink, _ = run_turn(ScriptedProvider(["<emo:happy>哈哈！"]))
    assert [d["emotion"] for d in sink.data_of("emotion")] == ["happy"]


def test_half_tag_at_stream_end_spills_as_plain_text() -> None:
    """流结束时的残留半标签按普通文本吐出（§4.2）。"""
    sink, _ = run_turn(ScriptedProvider(["你好<emo:ha"]))
    full = sink.data_of("reply_end")[0]["full_text"]
    assert full == "你好<emo:ha"
    # 半标签没有变成情绪事件，且没有自造情绪
    assert [d["emotion"] for d in sink.data_of("emotion")] == ["neutral"]


# ---------------------------------------------------------------- 多轮历史


def test_multi_turn_history_is_kept_and_replayed() -> None:
    """连续两轮：第二轮请求的 messages 应含 system + 第一轮原文 + 本轮输入。"""
    provider = ScriptedProvider(["第一轮回复"])
    _, sessions = run_turn(provider, user_text="第一轮问题")
    _, sessions = run_turn(provider, sessions, user_text="第二轮问题")

    assert len(provider.seen_messages) == 2
    first_request, second_request = provider.seen_messages

    # 第一轮：system + 本轮用户输入
    assert [m.role for m in first_request] == ["system", "user"]
    assert "小兔" in first_request[0].content  # system 含人格
    assert first_request[1].content == "第一轮问题"

    # 第二轮：system + 第一轮 user/assistant + 第二轮 user
    assert [m.role for m in second_request] == ["system", "user", "assistant", "user"]
    assert second_request[1].content == "第一轮问题"
    assert second_request[2].content == "第一轮回复"
    assert second_request[3].content == "第二轮问题"


# ---------------------------------------------------------------- 宠物名字注入（§7.6.3）


def test_pet_name_injected_per_turn_and_follows_config_change() -> None:
    """pet_name 回调每轮动态读：设置面板改名保存后，下一轮 system 即注新名。"""
    provider = ScriptedProvider(["收到"])
    sessions = SessionManager()
    current_name = ["小兔"]
    pipeline = ChatPipeline(provider=provider, pet_name=lambda: current_name[0])

    async def scenario() -> None:
        session = sessions.start("s")
        sink = FakeSink()
        await pipeline.run_turn(sink, session=session, user_text="你叫什么名字")
        current_name[0] = "毛毛"  # 模拟 set_config 保存新名字（配置热更新）
        await pipeline.run_turn(sink, session=session, user_text="再说一次")

    asyncio.run(scenario())

    first_system = provider.seen_messages[0][0]
    second_system = provider.seen_messages[1][0]
    assert first_system.role == "system" and second_system.role == "system"
    assert "你的名字叫「小兔」" in first_system.content
    assert "你的名字叫「毛毛」" in second_system.content
    assert "你的名字叫「小兔」" not in second_system.content


def test_no_pet_name_callback_keeps_old_prompt() -> None:
    """未注入回调（旧装配 / 测试替身场景）：system 里没有名字注入行（零回归）。"""
    provider = ScriptedProvider(["嗯"])
    run_turn(provider)
    assert "你的名字叫" not in provider.seen_messages[0][0].content


def test_interrupted_turn_records_partial_assistant_text() -> None:
    """中断后：已产出的半截回复进入历史（用户已看到），下一轮可见。"""
    provider = ScriptedProvider(["第一段", "第二段", "第三段"], delay=0.05)
    sessions = SessionManager()
    session = sessions.start("s")

    async def scenario() -> None:
        pipeline = ChatPipeline(provider=provider)
        sink = FakeSink()
        task = asyncio.create_task(pipeline.run_turn(sink, session=session, user_text="问"))
        # 等第一个 token 真正产出（避免固定 sleep 的时序脆弱）
        for _ in range(200):
            if any(t == "token" for t in sink.types()):
                break
            await asyncio.sleep(0.005)
        assert any(t == "token" for t in sink.types()), "流式输出未按预期开始"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    roles = [m.role for m in session.recent_messages()]
    assert roles == ["user", "assistant"]  # 半截回复已入历史
    assert session.recent_messages()[1].content == "第一段"  # 且只含已产出的部分


# ---------------------------------------------------------------- LLM 失败收尾


def test_llm_error_mid_stream_recovers_with_partial_text() -> None:
    error = LlmError(LlmErrorCode.LLM_RATE_LIMIT, "触发服务商限流（429），请稍后重试")
    provider = ScriptedProvider(["先出一部分", "<emo:happy>然后"], mid_error=error)
    sink, _ = run_turn(provider)

    assert sink.types()[-3:] == ["reply_end", "error", "state"]
    assert sink.events[-1][1]["state"] == "idle"
    assert sink.data_of("reply_end")[0]["full_text"] == "先出一部分然后"
    err = sink.data_of("error")[0]
    assert err["code"] == "LLM_RATE_LIMIT"
    assert "限流" in err["message"]


def test_llm_error_at_start_no_content() -> None:
    error = LlmError(LlmErrorCode.LLM_NO_KEY, "未配置 LLM API key，请在设置中填写后再试")
    provider = ScriptedProvider(start_error=error)
    sink, sessions = run_turn(provider)

    types = sink.types()
    assert types[0] == "state" and types[1] == "reply_start"
    assert types[-3:] == ["reply_end", "error", "state"]
    assert sink.data_of("reply_end")[0]["full_text"] == ""
    assert sink.data_of("error")[0]["code"] == "LLM_NO_KEY"
    # 失败轮次：user 保留、无空 assistant 消息
    session = sessions.get("test")
    assert session is not None
    assert [m.role for m in session.recent_messages()] == ["user"]


def test_unconfigured_service_reports_guidance_error() -> None:
    """未配置 AI 服务（base_url 空，首启引导）：明确引导错误、正常收尾不卡 thinking。

    真 provider 直连路径（非替身）：空地址在发请求前即报 LLM_NOT_CONFIGURED，
    不是网络层模糊错误；前端能据此引导用户去设置里选服务商。
    """
    provider = OpenAICompatProvider(
        base_url="", model="m", key_provider=lambda: "k-0123456789"
    )
    sink, _ = run_turn(provider)

    types = sink.types()
    assert types[0] == "state" and types[1] == "reply_start"
    assert types[-3:] == ["reply_end", "error", "state"]
    err = sink.data_of("error")[0]
    assert err["code"] == "LLM_NOT_CONFIGURED"
    assert "设置" in err["message"]  # 引导去设置里选服务商


# ---------------------------------------------------------------- Echo 分片性质


def test_echo_chunks_split_emotion_tag_in_the_middle() -> None:
    """Echo 固定回复的分片必须把 <emo:happy> 切在中间（跨片段解析的验证前提）。"""
    chunks = split_chunks(ECHO_REPLY, ECHO_CHUNK_SIZE)
    assert "".join(chunks) == ECHO_REPLY

    tag = "<emo:happy>"
    start = ECHO_REPLY.index(tag)
    end = start + len(tag)
    boundaries = [b for b in range(ECHO_CHUNK_SIZE, len(ECHO_REPLY), ECHO_CHUNK_SIZE) if start < b < end]
    assert len(boundaries) >= 2, "标签应跨三个片段（两个内部边界）"

    # 且该分片喂给解析器依然能正确还原（端到端性质）
    parser = EmotionTagParser()
    parts = []
    for chunk in chunks:
        parts.extend(parser.feed(chunk))
    parts.extend(parser.flush())
    assert [p.emotion for p in parts if isinstance(p, EmotionPart)] == ["happy", "thinking", "neutral"]
    assert "".join(p.text for p in parts if isinstance(p, TextPart)).startswith("你好呀！")


# ---------------------------------------------------------------- 中断收尾（§7.2）


def test_interrupt_ends_with_interrupted_reply() -> None:
    sink = FakeSink()
    pipeline = ChatPipeline(provider=EchoLLMProvider(delay=0.01))
    sessions = SessionManager()
    session = sessions.start("s")

    async def scenario() -> None:
        task = asyncio.create_task(pipeline.run_turn(sink, session=session, user_text="hi"))
        await asyncio.sleep(0.05)  # 等流水线进入流式阶段
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert sink.types()[-2] == "reply_end"
    assert sink.events[-2][1]["interrupted"] is True
    assert sink.events[-1] == ("state", {"state": "idle"})
    # 中断时已产出的部分文本与 token 拼接一致
    partial = "".join(d["text"] for d in sink.data_of("token"))
    assert sink.data_of("reply_end")[0]["full_text"] == partial
    # 且确实没有跑完整篇回复（干净全文 = 原文去掉 3 个情绪标签）
    full_len = len(ECHO_REPLY) - sum(len(t) for t in ("<emo:happy>", "<emo:thinking>", "<emo:neutral>"))
    assert 0 < len(partial) < full_len


# ---------------------------------------------------------------- 白名单过滤


def test_unknown_emotion_tag_filtered_out() -> None:
    sink, _ = run_turn(EchoLLMProvider(reply="嗨<emo:excited>！<emo:happy>真好", delay=0.0))
    assert [d["emotion"] for d in sink.data_of("emotion")] == ["happy"]
    assert sink.data_of("reply_end")[0]["full_text"] == "嗨！真好"



def test_finish_reason_length_sends_truncation_notice() -> None:
    """finish_reason=length（2026-12-25）：空正文提示思考耗尽长度，有正文提示被截断。"""

    class LengthProvider:
        def __init__(self, text: str) -> None:
            self._text = text

        async def stream_chat(self, messages: Any, **opts: Any):
            if self._text:
                yield Chunk(text=self._text)
            yield Chunk(text="", finished=True, finish_reason="length")

    sessions = SessionManager()
    sink_empty = FakeSink()
    session_empty = sessions.start("len-empty")
    asyncio.run(
        ChatPipeline(provider=LengthProvider("")).run_turn(
            sink_empty, session=session_empty, user_text="沙箱是什么"
        )
    )
    assert any(n["code"] == "reply_empty_truncated" for n in sink_empty.data_of("notice"))

    sink_part = FakeSink()
    session_part = sessions.start("len-part")
    asyncio.run(
        ChatPipeline(provider=LengthProvider("说一半")).run_turn(
            sink_part, session=session_part, user_text="讲讲沙箱"
        )
    )
    assert any(n["code"] == "reply_truncated" for n in sink_part.data_of("notice"))

    sink_stop = FakeSink()
    session_stop = sessions.start("len-stop")
    asyncio.run(
        ChatPipeline(provider=ScriptedProvider(["正常回答"])).run_turn(
            sink_stop, session=session_stop, user_text="嗨"
        )
    )
    assert sink_stop.data_of("notice") == []


def test_reply_end_carries_round_stats() -> None:
    """对话模式轮次统计（2026-12-25）：usage / 调用次数 / 生成时长 / 上下文 / 费用。"""
    from types import SimpleNamespace

    from backend.modules.llm.provider import TokenUsage
    from backend.shared.config import AppConfig

    class UsageProvider:
        async def stream_chat(self, messages: Any, **opts: Any):
            yield Chunk(text="你好<emo:happy>")
            yield Chunk(
                text="",
                finished=True,
                finish_reason="stop",
                usage=TokenUsage(input=100, output=20, cache_read=50),
            )

    sink, _ = run_turn(UsageProvider())
    stats = sink.data_of("reply_end")[0]["stats"]
    assert stats["calls"] == 1
    assert (stats["input"], stats["output"], stats["cacheRead"]) == (100, 20, 50)
    assert stats["contextUsed"] == 170
    assert stats["genMs"] >= 0 and stats["durationMs"] >= 0
    assert "contextWindow" not in stats and "cost" not in stats

    # 带模型配置：上下文窗口与费用估算
    sessions = SessionManager()
    session = sessions.start("stats-cfg")
    sink2 = FakeSink()
    pipeline = ChatPipeline(
        provider=UsageProvider(),
        config=lambda: AppConfig.model_validate({"llm": {"model": "deepseek-flash"}}),
    )
    asyncio.run(pipeline.run_turn(sink2, session=session, user_text="嗨"))
    stats2 = sink2.data_of("reply_end")[0]["stats"]
    assert stats2["contextWindow"] == 1_000_000
    assert isinstance(stats2["cost"], float) and stats2["cost"] > 0
