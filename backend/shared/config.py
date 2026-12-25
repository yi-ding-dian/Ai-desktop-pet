"""config.toml 加载与写回（Pydantic 校验 + 默认值）。

- 结构对应设计文档 §6.3；
- 文件不存在时，向 PET_DATA_DIR 生成默认模板（含注释）；
- ``save_config``：设置面板保存后把配置写回 config.toml——**保留原有注释与排版**
  的逐字段更新（tomlkit）；格式类校验（base_url / quiet_hours 等）收敛在本文件的
  Pydantic 校验器里，读取（手改文件）与写回（设置面板）走同一套规则；
- API key 不进此文件（存系统 keyring，见设计文档 §6.3）。
"""

from __future__ import annotations

import contextlib
import os
import re
import tempfile
import tomllib
from pathlib import Path
from typing import Literal

import tomlkit
from loguru import logger
from pydantic import BaseModel, Field, field_validator, model_validator

from backend.shared.paths import get_config_path

DEFAULT_CONFIG_TEMPLATE = """\
# AI 桌面宠物配置文件（可手工编辑，设置面板修改后也会写回此文件）
# 注意：API key 不写入本文件（存系统 keyring）。

[llm]
# OpenAI 兼容端点：留空 = 未配置（首启引导里选服务商，或手工填，如 https://api.deepseek.com/v1）
base_url    = ""
model       = "deepseek-flash"
# 多个模型/Key 配置（设置 → LLM 管理）：[[llm.profiles]] 存全部配置，active_profile 指定当前生效；
# base_url / model 始终同步为当前生效配置（旧读取方直接读这两个字段）。API key 仍存系统 keyring（按配置各一条）。
active_profile = "default"
temperature = 0.8
# 最大回复长度：推理型模型（如 deepseek-flash）的思考过程也消耗 token，需给足
max_tokens  = 768
# 上下文预算（tokens）：历史 + 记忆 + 文件 + 问题超过此值时先丢历史；文件仍超则拒绝。
# 注意不要超过所用模型的实际上下文窗口（8,000–200,000）。
context_tokens = 100000

[embedding]
mode  = "follow"   # follow=复用对话服务商 / custom=单独配置
model = ""

[pet]
name     = "小兔"
scale    = 1.0
idle_fps = 10
# 回复气泡自动收起时间（秒）：0 = 不自动收起；其余范围 5–300
bubble_idle_seconds = 30
# 宠物是否跟随工作模式窗口 / 教学黑板（false = 打开时留在原地不移动）
follow_window = true

[voice]            # Phase 2：语音播报（TTS）
enabled  = true
provider = "edge"
voice    = "zh-CN-XiaoxiaoNeural"

[behavior]         # Phase 3：自主行为引擎
enabled            = true
proactive_enabled  = true
greeting           = true
# 免打扰时段（本地时间，可跨午夜；空 = 无免打扰）：命中期间不做任何自主行为
quiet_hours        = []
# 自主行为的空闲间隔（秒）——两次行为之间的随机等待范围
idle_min_seconds   = 10.0
idle_max_seconds   = 40.0

[memory]           # Phase 3：长期记忆（结构化 + 规则召回；向量待网关支持 embedding）
enabled                = true
idle_seconds           = 300   # 会话空闲多久后触发记忆提取（秒）
check_interval_seconds = 15    # 空闲扫描周期（秒）

[files]            # 文件分析：本地文本/代码文件的读取限额
# 本轮所有附件正文合计上限（字）。超过直接拒绝、不调用模型（1,000–100,000）
max_chars    = 20000
# 单个文件字节上限（超过则不读入；默认 20MB）
max_bytes    = 20971520
# 图片（需要多模态模型）：PNG/JPEG/WebP/GIF，单张上限 8MB
allow_images    = true
max_image_bytes = 8388608
# 单轮最多几个文件/图片
max_per_turn = 3

[reminders]        # 提醒：到点宠物主动气泡 + 可选语音（2026-10-18）
enabled                     = true
# 到点是否语音播报（默认关闭：气泡一定会出，语音只是附加通道；全局语音关闭时自动静默）
voice                       = false
# 免打扰时段策略：normal=照常提醒 / silent=只出气泡不出声（时段沿用 [behavior].quiet_hours）
quiet_hours_policy          = "normal"
# 一次最多合并/补报几条提醒（1–10；同一轮到期的会合并成一条列表气泡）
max_catchup                 = 10
# 宠物隐藏时是否补系统通知
os_notification_when_hidden = true
# 二期"稍后提醒"默认分钟数（当前仅存配置）
snooze_minutes              = 10

[agent]            # 任务模式（2026-10-25）
# 默认工作区：新任务从这里开始执行；留空 = 平台默认
#（Windows / Linux 都是「用户文档目录/ai-desktop-pet」）。
# 必须是绝对路径；目录不存在时任务页会报错让你重新选择，不会静默换目录。
default_workspace = ""
# 任务页顶部显示项（默认都关闭；开启余额后每 10 分钟查询一次）
show_balance = false
show_model   = false
show_cost    = false
# 任务模式思考强度：low / high / max（默认 high；下次新任务生效）
thinking_level = "high"
# 命令沙箱（Linux 用 bubblewrap）：开启后 bash 默认在沙箱内执行
#（系统只读、仅工作区可写、/tmp 独立、默认断网）；需要联网/出沙箱会请用户确认。
# 保存时同步到主进程；bwrap 不可用或非 Linux 自动降级为直接执行。
sandbox = true
# 自动压缩上下文：上下文占用达到 80% 时在下一轮开始前自动摘要压缩历史（默认开启）
auto_compact = true

[search]           # 联网搜索（DeepSeek Search / Fetch，2026-10-18；默认开启）
# 打开后模型可调用 web_search / web_fetch：先搜网页、读结果，再回答。
# 计费：Search / Fetch 各 ¥5 / 1000 次成功请求；北京时间 2026-11-01 00:00 起计费
#（失败、无结果、超时不计费；count 不影响单次价格）。API Key 复用 [llm] 的 DeepSeek Key。
enabled          = true
# DeepSeek 官方接口根地址（不是对话 base_url；换网关时可改）
base_url         = "https://api.deepseek.com"
# 每次搜索返回几条（1–50；默认 5，控制上下文与 token）
count            = 5
# 是否让 Search 直接返回网页正文（默认 false：用 summary，正文交给 web_fetch）
need_content     = false
# 单次请求超时（秒）
timeout_seconds  = 15
# web_fetch 注入给模型的正文上限（字）；超出截断
max_fetch_chars  = 6000
"""


#: 免打扰时段条目格式：HH:MM-HH:MM（24 小时制；与行为引擎 rules.parse_quiet_hours 同义）
_QUIET_HOURS_PATTERN = re.compile(r"^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$")


class LlmProfile(BaseModel):
    """一个可切换的 LLM 配置档案（2026-12-25）。

    只存 id/名称/base_url/model；API key 按档案各存一条（keyring，不入配置文件）。
    ``default`` 档案是旧单配置迁移来的，不可删除；key 沿用旧的 ``llm_api_key`` 条目。
    """

    id: str
    name: str
    base_url: str = ""
    model: str = "deepseek-flash"

    @field_validator("id")
    @classmethod
    def _check_id(cls, value: str) -> str:
        text = value.strip()
        if (
            not text
            or len(text) > 40
            or not all(ch.isalnum() or ch in "_-" for ch in text)
        ):
            raise ValueError("llm.profiles[].id 只能是字母/数字/下划线/连字符（1–40 字符）")
        return text

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str) -> str:
        text = " ".join(value.split())
        if not text:
            raise ValueError("配置名称不能为空")
        if len(text) > 40:
            raise ValueError("配置名称过长（最多 40 字）")
        return text

    @field_validator("base_url")
    @classmethod
    def _check_base_url(cls, value: str) -> str:
        return _validate_llm_base_url(value)

    @field_validator("model")
    @classmethod
    def _check_model(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("model 不能为空")
        return text


#: 最多保留多少个 LLM 配置档案
_MAX_LLM_PROFILES = 20


def _validate_llm_base_url(value: str) -> str:
    """LLM API 地址校验（空 = 未配置合法；非空须 http(s):// 且含主机名）。"""
    text = value.strip()
    if not text:
        return ""
    if not text.startswith(("http://", "https://")):
        raise ValueError("base_url 必须是 http:// 或 https:// 开头的地址")
    if not text.split("://", 1)[1].split("/", 1)[0]:
        raise ValueError("base_url 缺少主机名（如 http://127.0.0.1:3000/v1）")
    return text


class LlmConfig(BaseModel):
    """对话模型配置（BYOK：key 在 keyring，不在此处）。

    ``base_url`` 默认空 = **未配置态**（首启引导：用户还没选服务商；
    留空合法，聊天时以 error{LLM_NOT_CONFIGURED} 引导去设置）。

    多配置（2026-12-25）：``profiles`` 保存所有可切换配置、``active_profile`` 指定
    当前生效；``base_url`` / ``model`` 始终同步为当前档案的值（旧读取方零改动）。
    旧配置（无 profiles）自动迁移为 ``default`` 档案。
    """

    base_url: str = ""
    model: str = "deepseek-flash"
    active_profile: str = "default"
    profiles: list[LlmProfile] = Field(default_factory=list)
    temperature: float = 0.8
    # 推理型模型思考也占 token，默认给足 768，避免思考吃光导致空回复
    max_tokens: int = 768
    # 上下文预算（tokens，含输入 + 输出预留）：超预算先丢历史、文件仍超则拒绝。
    # 100k 是产品默认上限；实际使用须 ≤ 模型上下文窗口（由用户在设置里调整）。
    context_tokens: int = 100_000

    @field_validator("context_tokens")
    @classmethod
    def _check_context_tokens(cls, value: int) -> int:
        """夹在 8,000–200,000：太小连文件都放不下，太大容易超过模型窗口。"""
        if value < 8_000 or value > 200_000:
            raise ValueError("llm.context_tokens 必须在 8,000–200,000 之间")
        return value

    @field_validator("base_url")
    @classmethod
    def _check_base_url(cls, value: str) -> str:
        """空 = 未配置（合法态，放行）；非空必须是以 http(s):// 开头、含主机的合法端点。"""
        return _validate_llm_base_url(value)

    @field_validator("model")
    @classmethod
    def _check_model(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("model 不能为空")
        return text

    @model_validator(mode="after")
    def _normalize_profiles(self) -> "LlmConfig":
        """规范化多配置：旧配置补 default 档案、修正 active、同步生效字段。

        主字段（base_url/model）与 active 档案的优先级：
        - 显式提供了 base_url/model（旧语义：手改 config.toml、直接构造/校验、测试）→
          以主字段为准更新当前档案；
        - 只提供了 profiles（新语义：调用方只改档案列表/切换）→ 以当前档案为准同步主字段。
        """
        if len(self.profiles) > _MAX_LLM_PROFILES:
            raise ValueError(f"llm.profiles 最多 {_MAX_LLM_PROFILES} 个配置")
        ids = [item.id for item in self.profiles]
        if len(set(ids)) != len(ids):
            raise ValueError("llm.profiles 的 id 不能重复")
        explicit_main = "base_url" in self.model_fields_set or "model" in self.model_fields_set
        if not self.profiles:
            # 旧配置/首次升级：用当前字段生成 default 档案（key 沿用旧条目）
            self.profiles = [
                LlmProfile(
                    id="default",
                    name="默认配置",
                    base_url=self.base_url,
                    model=self.model,
                )
            ]
            self.active_profile = "default"
            return self
        if self.active_profile not in ids:
            self.active_profile = "default" if "default" in ids else ids[0]
        active = next(item for item in self.profiles if item.id == self.active_profile)
        if explicit_main:
            active.base_url = self.base_url
            active.model = self.model
        else:
            # base_url / model 始终等于当前生效档案（旧读取方直接读这两个字段）
            self.base_url = active.base_url
            self.model = active.model
        return self


class EmbeddingConfig(BaseModel):
    """向量化服务配置（默认复用对话服务商）。"""

    mode: str = "follow"  # follow / custom
    model: str = ""


class PetConfig(BaseModel):
    """宠物外观与聊天气泡配置。"""

    name: str = "小兔"
    scale: float = 1.0
    idle_fps: int = 10
    #: 回复气泡自动收起时间（秒）；0 = 不自动收起
    bubble_idle_seconds: int = 30
    #: 宠物是否跟随工作模式窗口 / 教学黑板（2026-12-24）：false = 打开时留在原地不移动
    follow_window: bool = True

    @field_validator("scale")
    @classmethod
    def _check_scale(cls, value: float) -> float:
        """宠物缩放档位：前端提供 0.8/0.9/1.0/1.1/1.2 五档（2026-10-21）。

        主进程渲染层按档位套用同一组窗口/坐标几何；超出档位的值没有对应布局，
        因此直接拒绝，避免手改配置后界面错位。
        """
        allowed = (0.8, 0.9, 1.0, 1.1, 1.2)
        if not any(abs(value - a) < 1e-6 for a in allowed):
            raise ValueError("pet.scale 必须是 0.8/0.9/1.0/1.1/1.2 之一")
        return value

    @field_validator("bubble_idle_seconds")
    @classmethod
    def _check_bubble_idle_seconds(cls, value: int) -> int:
        """0（不自动收起）或 5–300 秒；避免 1–4 秒读都读不完。"""
        if value != 0 and (value < 5 or value > 300):
            raise ValueError("pet.bubble_idle_seconds 必须为 0 或 5–300")
        return value

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str) -> str:
        """宠物名字：非空、不宜过长（它会被注入 system prompt 并展示在 UI 上）。"""
        text = value.strip()
        if not text:
            raise ValueError("pet.name 不能为空（请给宠物起一个名字）")
        if len(text) > 20:
            raise ValueError("pet.name 过长（最多 20 个字符）")
        return text


class VoiceConfig(BaseModel):
    """语音配置（Phase 2：TTS 播报，默认开启——免费零配置，失败自动降级）。"""

    enabled: bool = True
    provider: str = "edge"
    voice: str = "zh-CN-XiaoxiaoNeural"


class BehaviorConfig(BaseModel):
    """自主行为配置（Phase 3）。

    ``quiet_hours``：免打扰时段列表，条目形如 ``"23:00-07:00"``（本地时间，可跨午夜）；
    默认空列表 = 无免打扰。``idle_*_seconds``：两次行为之间的随机空闲间隔。
    """

    enabled: bool = True
    proactive_enabled: bool = True
    greeting: bool = True
    quiet_hours: list[str] = Field(default_factory=list)
    idle_min_seconds: float = 10.0
    idle_max_seconds: float = 40.0

    @field_validator("quiet_hours")
    @classmethod
    def _check_quiet_hours(cls, value: list[str]) -> list[str]:
        """条目必须形如 ``HH:MM-HH:MM``（空串条目容忍，与行为引擎解析器一致）。"""
        checked: list[str] = []
        for item in value:
            text = str(item).strip()
            if text and not _QUIET_HOURS_PATTERN.match(text):
                raise ValueError(
                    f"quiet_hours 条目格式应为 'HH:MM-HH:MM'（如 '23:00-07:00'）：{item!r}"
                )
            checked.append(text)
        return checked


class MemoryConfig(BaseModel):
    """长期记忆配置（Phase 3：会话空闲后后台提取，§4.3/§7.1）。

    - ``idle_seconds``：会话空闲多久后触发记忆提取（默认 5 分钟）；
    - ``check_interval_seconds``：空闲扫描周期。
    """

    enabled: bool = True
    idle_seconds: int = 300
    check_interval_seconds: int = 15


class FileConfig(BaseModel):
    """文件分析限额（P1：本地文本/代码文件）。

    ``max_chars`` 是**本轮合计**（不是单文件各自）——两个 9k 字文件合计 18k，
    默认 20k 尚可；超过就直接拒绝整轮，避免"单看都没超、合起来爆预算"。
    """

    max_chars: int = 20_000
    max_bytes: int = 20 * 1024 * 1024
    max_per_turn: int = 3
    #: 是否允许发送图片（需多模态模型；关闭时图片在本地被拒绝，不发 API 请求）
    allow_images: bool = True
    #: 单张图片字节上限（base64 后约 +33%，默认 8MB）
    max_image_bytes: int = 8 * 1024 * 1024

    @field_validator("max_chars")
    @classmethod
    def _check_max_chars(cls, value: int) -> int:
        if value < 1_000 or value > 100_000:
            raise ValueError("files.max_chars 必须在 1,000–100,000 之间")
        return value

    @field_validator("max_bytes")
    @classmethod
    def _check_max_bytes(cls, value: int) -> int:
        if value < 1024 * 1024 or value > 100 * 1024 * 1024:
            raise ValueError("files.max_bytes 必须在 1MB–100MB 之间")
        return value

    @field_validator("max_per_turn")
    @classmethod
    def _check_max_per_turn(cls, value: int) -> int:
        if value < 1 or value > 10:
            raise ValueError("files.max_per_turn 必须在 1–10 之间")
        return value

    @field_validator("max_image_bytes")
    @classmethod
    def _check_max_image_bytes(cls, value: int) -> int:
        if value < 1024 * 1024 or value > 20 * 1024 * 1024:
            raise ValueError("files.max_image_bytes 必须在 1MB–20MB 之间")
        return value


class ReminderConfig(BaseModel):
    """提醒配置（2026-10-18，方案见仓库根 `待做方案.md`）。

    - ``enabled``：总开关（关闭后已有提醒保留，只是不再到点推送）；
    - ``voice``：到点是否语音播报，**默认关闭**（气泡无论语音开关都会出现，
      语音只是附加通道；全局语音关闭时也自然静默）；
    - ``quiet_hours_policy``：免打扰时段策略（时段沿用 ``[behavior].quiet_hours``）：
      ``normal`` = 照常提醒，``silent`` = 只出气泡不出声；
    - ``max_catchup``：一次 tick 最多合并/补报几条（同一轮到期会列在同一气泡里）。
    """

    enabled: bool = True
    voice: bool = False
    quiet_hours_policy: str = "normal"
    max_catchup: int = 10
    os_notification_when_hidden: bool = True
    snooze_minutes: int = 10

    @field_validator("quiet_hours_policy")
    @classmethod
    def _check_policy(cls, value: str) -> str:
        text = value.strip().lower()
        if text not in ("normal", "silent"):
            raise ValueError("reminders.quiet_hours_policy 只支持 normal / silent")
        return text

    @field_validator("max_catchup")
    @classmethod
    def _check_max_catchup(cls, value: int) -> int:
        if value < 1 or value > 10:
            raise ValueError("reminders.max_catchup 必须在 1–10 之间")
        return value

    @field_validator("snooze_minutes")
    @classmethod
    def _check_snooze(cls, value: int) -> int:
        if value < 1 or value > 120:
            raise ValueError("reminders.snooze_minutes 必须在 1–120 之间")
        return value


class SearchConfig(BaseModel):
    """联网搜索配置（2026-10-18：DeepSeek Search / Fetch）。

    - ``enabled`` 默认 **True**：联网搜索默认可用；调用会按次计费
      （2026-11-01 00:00 北京时间起），用户可在设置 → 搜索里随时关闭；
    - ``base_url`` 是 DeepSeek 官方接口根地址（``https://api.deepseek.com``），
      不是对话模型的 base_url；API Key 复用 ``[llm]`` 的 DeepSeek Key；
    - ``count`` 只控制返回条数，不影响单次价格；
    - ``need_content`` 默认 false：Search 用 600–800 字 summary 给模型读，
      需要正文时由 ``web_fetch`` 单独抓取（控制 token）。
    """

    enabled: bool = True
    base_url: str = "https://api.deepseek.com"
    count: int = 5
    need_content: bool = False
    timeout_seconds: int = 15
    max_fetch_chars: int = 6000

    @field_validator("base_url")
    @classmethod
    def _check_base_url(cls, value: str) -> str:
        text = value.strip().rstrip("/")
        if not text.startswith(("http://", "https://")):
            raise ValueError("search.base_url 必须是 http:// 或 https:// 开头的地址")
        if not text.split("://", 1)[1].split("/", 1)[0]:
            raise ValueError("search.base_url 缺少主机名（如 https://api.deepseek.com）")
        return text

    @field_validator("count")
    @classmethod
    def _check_count(cls, value: int) -> int:
        if value < 1 or value > 50:
            raise ValueError("search.count 必须在 1–50 之间")
        return value

    @field_validator("timeout_seconds")
    @classmethod
    def _check_timeout(cls, value: int) -> int:
        if value < 1 or value > 60:
            raise ValueError("search.timeout_seconds 必须在 1–60 秒之间")
        return value

    @field_validator("max_fetch_chars")
    @classmethod
    def _check_max_fetch_chars(cls, value: int) -> int:
        if value < 1_000 or value > 50_000:
            raise ValueError("search.max_fetch_chars 必须在 1,000–50,000 之间")
        return value


class AgentConfig(BaseModel):
    """任务模式配置（2026-10-25）。

    ``default_workspace``：新任务的默认工作区；空 = 平台默认（用户文档目录下的
    ``ai-desktop-pet``）。这里只做**语法**校验（绝对路径），不检查目录是否存在——
    目录可能被用户临时删掉，读取配置时不能因此让整个配置加载失败；真正的可用性
    由主进程在启动任务前校验并给出可读错误。

    ``show_balance`` / ``show_model`` / ``show_cost``：任务页顶部的三个显示开关，
    默认全部关闭；关闭余额时后端连 ``/user/balance`` 都不会请求。

    ``thinking_level``：任务模式思考强度（low / high / max），下次新任务生效；
    对话模式不受影响。

    ``sandbox``：命令沙箱开关（默认开；2026-12-25）。Linux 上 bash 默认在
    bubblewrap 沙箱内执行；设置窗保存时经 IPC 同步到主进程（userData/agent-sandbox.json），
    bwrap 不可用或非 Linux 自动降级。
    """

    default_workspace: str = ""
    #: 任务页顶部显示项（默认全部关闭）
    show_balance: bool = False
    show_model: bool = False
    show_cost: bool = False
    #: 思考强度（任务模式；下次新任务生效）
    thinking_level: Literal["low", "high", "max"] = "high"
    #: 命令沙箱（Linux bwrap；默认开）
    sandbox: bool = True
    #: 自动压缩上下文（2026-12-25；占用达 80% 在下一轮开始前自动摘要压缩；默认开）
    auto_compact: bool = True

    @field_validator("default_workspace")
    @classmethod
    def _check_default_workspace(cls, value: str) -> str:
        text = value.strip()
        if not text:
            return ""
        if "\x00" in text:
            raise ValueError("agent.default_workspace 不能包含非法字符")
        if text.startswith("\\\\"):
            raise ValueError("agent.default_workspace 不支持网络路径（UNC）")
        path = Path(text)
        if not path.is_absolute():
            raise ValueError("agent.default_workspace 必须是绝对路径（~ 不会展开）")
        if path.parent == path:
            raise ValueError("agent.default_workspace 不能是磁盘根目录")
        return text


class AppConfig(BaseModel):
    """完整配置（缺省字段自动取默认值，容忍用户手改 TOML 的遗漏）。"""

    llm: LlmConfig = Field(default_factory=LlmConfig)
    embedding: EmbeddingConfig = Field(default_factory=EmbeddingConfig)
    pet: PetConfig = Field(default_factory=PetConfig)
    voice: VoiceConfig = Field(default_factory=VoiceConfig)
    behavior: BehaviorConfig = Field(default_factory=BehaviorConfig)
    memory: MemoryConfig = Field(default_factory=MemoryConfig)
    files: FileConfig = Field(default_factory=FileConfig)
    reminders: ReminderConfig = Field(default_factory=ReminderConfig)
    search: SearchConfig = Field(default_factory=SearchConfig)
    agent: AgentConfig = Field(default_factory=AgentConfig)


def load_config(path: Path | None = None) -> AppConfig:
    """读取 config.toml；文件不存在时生成默认模板并返回默认配置。"""
    config_path = path or get_config_path()
    if not config_path.exists():
        config_path.parent.mkdir(parents=True, exist_ok=True)
        config_path.write_text(DEFAULT_CONFIG_TEMPLATE, encoding="utf-8")
        return AppConfig()

    with config_path.open("rb") as f:
        raw = tomllib.load(f)
    return AppConfig.model_validate(raw)


def save_config(config: AppConfig, path: Path | None = None) -> Path:
    """把配置写回 config.toml（保留原有注释与排版的逐字段更新，原子落盘）；返回写入路径。

    - 已存在的文件：用 tomlkit 原位更新已知字段——**用户手写的注释、排版与
      自定义段落原样保留**（§6.3：本文件用户可见、设置面板可读写）；
    - 文件不存在 / 语法已损坏：以内置默认模板为种子生成（含段落注释）；
    - **API key 绝不写入本文件**（key 单独走 keyring，见 shared.secrets）。
    """
    config_path = path or get_config_path()
    config_path.parent.mkdir(parents=True, exist_ok=True)

    document = _load_document(config_path)
    _update_document(document, config)

    # 原子写：临时文件 + os.replace——避免半写文件被随后的 load_config 读到
    fd, tmp_name = tempfile.mkstemp(
        prefix=".config-", suffix=".tmp", dir=config_path.parent
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(tomlkit.dumps(document))
        os.replace(tmp_name, config_path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise
    return config_path


def _load_document(config_path: Path) -> tomlkit.TOMLDocument:
    """读取待更新的 TOML 文档：文件合法 → 原位保留；不存在 / 损坏 → 默认模板种子。"""
    if not config_path.exists():
        return tomlkit.parse(DEFAULT_CONFIG_TEMPLATE)
    try:
        return tomlkit.parse(config_path.read_text(encoding="utf-8"))
    except tomlkit.exceptions.ParseError as exc:
        # 语法已损坏（用户手改出错）：无从保留，以默认模板重建——保存总能成功
        logger.warning("config.toml 语法损坏，本次保存以默认模板重建：{}", exc)
        return tomlkit.parse(DEFAULT_CONFIG_TEMPLATE)


def _update_document(document: tomlkit.TOMLDocument, config: AppConfig) -> None:
    """把配置逐字段写入文档：已有字段原位更新（注释保留）、缺段补建、未知内容不动。"""
    for section, fields in config.model_dump().items():
        table = document.get(section)
        if not isinstance(table, tomlkit.items.Table):
            # 缺段 / 用户写成了非表：整段重建（其余段落不受影响）
            table = tomlkit.table()
            document[section] = table
        for name, value in fields.items():
            table[name] = value
