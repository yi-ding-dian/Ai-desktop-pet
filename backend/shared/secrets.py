"""API key 读取链与全链路脱敏（设计文档 §6.3）。

读取优先级：
    环境变量 ``PET_LLM_KEY`` > 系统 keyring > 本地文件 ``PET_DATA_DIR/llm_secret.json``（权限 600）

写入策略：keyring 可用则写 keyring；不可用/写入失败则落到 600 权限文件。

安全红线（全项目约定）：
- key 明文**不得**出现在代码、日志、异常信息、WS 事件与测试输出中；
- 需要展示时一律走 :func:`mask_secret`；
- 拼接自由文本（尤其是来自第三方 SDK 的错误信息）时走 :func:`redact`，
  依赖 :func:`register_secret` 登记的进程内密钥集合做兜底清洗。

注意：本模块只负责"读写 key"这一件事；key 的使用方（llm provider）不感知存储细节。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from backend.shared.paths import ensure_data_dir, get_data_dir

# —— 存储常量 ——

ENV_KEY_NAME = "PET_LLM_KEY"  # 环境变量名（最高优先级）
KEYRING_SERVICE = "ai-desktop-pet"  # keyring 服务名
KEYRING_USERNAME = "llm_api_key"  # 默认档案的 keyring 用户名；其它档案用 "llm_api_key:<id>"
SECRET_FILE_NAME = "llm_secret.json"  # 兜底文件（PET_DATA_DIR 下，权限 600）
_SECRET_FILE_MODE = 0o600
DEFAULT_PROFILE_ID = "default"


def secret_file_path() -> Path:
    """兜底密钥文件路径（PET_DATA_DIR/llm_secret.json）。"""
    return get_data_dir() / SECRET_FILE_NAME


# —— 脱敏工具 ——


def mask_secret(secret: str | None) -> str:
    """把 key 变成可安全展示的掩码（如 ``sk-****f3a9``）。

    - None / 空串 → ``(未配置)``
    - 过短的字符串（≤8）全掩码，避免通过掩码反推
    """
    if not secret:
        return "(未配置)"
    if len(secret) <= 8:
        return "****"
    return f"{secret[:3]}****{secret[-4:]}"


# 进程内已见过的密钥集合（供 redact 兜底清洗任意文本）
_known_secrets: set[str] = set()


def register_secret(secret: str | None) -> None:
    """登记一个密钥；此后 :func:`redact` 会在任意文本中把它替换为掩码。"""
    if secret and len(secret) >= 8:
        _known_secrets.add(secret)


def redact(text: str) -> str:
    """把文本中出现的已登记密钥替换为掩码（第三方 SDK 错误信息的兜底清洗）。"""
    for secret in _known_secrets:
        if secret in text:
            text = text.replace(secret, mask_secret(secret))
    return text


# —— 读取链 ——


def get_llm_key() -> str | None:
    """按优先级读取默认档案的 LLM API key；读到的 key 自动登记进脱敏集合，未配置返回 None。"""
    key = _from_env() or _from_keyring() or _from_file()
    if key:
        register_secret(key)
    return key


def get_llm_key_for_profile(profile_id: str | None) -> str | None:
    """按档案读取 LLM API key（2026-12-25）。

    - 空 / ``default``：走旧的读取链（env > keyring ``llm_api_key`` > 文件）；
    - 其它档案：env（若设置，最高优先级）> keyring ``llm_api_key:<id>`` > 文件 ``profiles.<id>``。
    """
    pid = (profile_id or "").strip()
    if not pid or pid == DEFAULT_PROFILE_ID:
        return get_llm_key()
    value = (
        _from_env()
        or (_profile_keyring_get(pid) or "").strip()
        or (_from_file_profile(pid) or "").strip()
    )
    key = value or None
    if key:
        register_secret(key)
    return key


def active_profile_id() -> str:
    """当前生效的 LLM 档案 id（读 config；失败/缺失回退 default）。"""
    try:
        from backend.shared.config import load_config

        llm = getattr(load_config(), "llm", None)
        pid = getattr(llm, "active_profile", None)
        return str(pid).strip() if pid else DEFAULT_PROFILE_ID
    except Exception:
        return DEFAULT_PROFILE_ID


def get_active_llm_key() -> str | None:
    """当前生效档案的 LLM API key（对话/搜索/任务共用；profile 切换后下一次请求生效）。"""
    pid = active_profile_id()
    if pid == DEFAULT_PROFILE_ID:
        return get_llm_key()
    return get_llm_key_for_profile(pid)


def has_llm_key() -> bool:
    """是否已配置 LLM API key（不读出内容）。"""
    return get_llm_key() is not None


def _from_env() -> str | None:
    value = (os.environ.get(ENV_KEY_NAME) or "").strip()
    return value or None


def _from_keyring() -> str | None:
    """读 keyring；不可用（无 Secret Service / 无会话）或未配置时返回 None。"""
    value = (_keyring_get() or "").strip()
    return value or None


def _keyring_get() -> str | None:
    """keyring 读取原语（独立函数便于测试替换）；任何异常都视为不可用。"""
    try:
        import keyring

        return keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME)
    except Exception:
        return None


def _profile_username(profile_id: str) -> str:
    return f"{KEYRING_USERNAME}:{profile_id}"


def _profile_keyring_get(profile_id: str) -> str | None:
    """非默认档案的 keyring 读取（异常视为不可用）。"""
    try:
        import keyring

        return keyring.get_password(KEYRING_SERVICE, _profile_username(profile_id))
    except Exception:
        return None


def _profile_keyring_set(profile_id: str, key: str) -> bool:
    """非默认档案的 keyring 写入；失败返回 False 由上层回退文件。"""
    try:
        import keyring

        keyring.set_password(KEYRING_SERVICE, _profile_username(profile_id), key)
        return True
    except Exception:
        return False


def _profile_keyring_delete(profile_id: str) -> None:
    """删除非默认档案的 keyring 条目（失败忽略）。"""
    try:
        import keyring

        keyring.delete_password(KEYRING_SERVICE, _profile_username(profile_id))
    except Exception:
        pass


def _keyring_set(key: str) -> bool:
    """keyring 写入原语（独立函数便于测试替换）；失败返回 False 由上层回退文件。"""
    try:
        import keyring

        keyring.set_password(KEYRING_SERVICE, KEYRING_USERNAME, key)
        return True
    except Exception:
        return False


def _load_secret_data() -> dict:
    """读兜底 JSON（损坏/不存在视为空 dict）。"""
    path = secret_file_path()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def _from_file() -> str | None:
    """读兜底文件（默认档案）；不存在 / 损坏时返回 None。"""
    value = str(_load_secret_data().get("llm_api_key") or "").strip()
    return value or None


def _from_file_profile(profile_id: str) -> str | None:
    """读兜底文件里某个非默认档案的 key。"""
    profiles = _load_secret_data().get("profiles")
    if not isinstance(profiles, dict):
        return None
    value = str(profiles.get(profile_id) or "").strip()
    return value or None


def _write_file(key: str) -> Path:
    return _write_secret_data_update(lambda data: data.__setitem__("llm_api_key", key))


def _write_file_profile(profile_id: str, key: str) -> Path:
    def update(data: dict) -> None:
        profiles = data.get("profiles")
        if not isinstance(profiles, dict):
            profiles = {}
        profiles[profile_id] = key
        data["profiles"] = profiles

    return _write_secret_data_update(update)


def _write_secret_data_update(mutate) -> Path:
    """读旧数据 → 改 → 600 权限写回（保留其它档案的 key）。"""
    data = _load_secret_data()
    mutate(data)
    path = ensure_data_dir() / SECRET_FILE_NAME
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, _SECRET_FILE_MODE)
    try:
        f = os.fdopen(fd, "w", encoding="utf-8")
    except Exception:
        os.close(fd)  # fdopen 失败时 fd 未被接管，需自行关闭
        raise
    with f:  # 成功接管后由文件对象负责关闭
        json.dump(data, f, ensure_ascii=False)
    os.chmod(path, _SECRET_FILE_MODE)  # 文件可能先前以更宽权限存在，强制校正
    return path


# —— 写入 ——


def _write_keyring(key: str) -> bool:
    """写 keyring；不可用 / 失败返回 False（由调用方回退到文件）。"""
    return _keyring_set(key)


def set_llm_key(key: str) -> str:
    """持久化默认档案的 key（keyring 优先，失败落 600 文件）；返回落点描述，供调用方记日志。

    返回值形如 ``"keyring"`` 或 ``"file:<路径>"``（不含 key 本身）。
    """
    key = (key or "").strip()
    if not key:
        raise ValueError("key 不能为空")
    register_secret(key)

    if _write_keyring(key):
        return "keyring"
    return f"file:{_write_file(key)}"


def set_llm_key_for_profile(profile_id: str | None, key: str) -> str:
    """持久化指定档案的 key（default 走旧条目；其它档案落 keyring 独立条目 / 兜底文件）。"""
    pid = (profile_id or "").strip() or DEFAULT_PROFILE_ID
    key = (key or "").strip()
    if not key:
        raise ValueError("key 不能为空")
    register_secret(key)
    if pid == DEFAULT_PROFILE_ID:
        return set_llm_key(key)
    if _profile_keyring_set(pid, key):
        return "keyring"
    return f"file:{_write_file_profile(pid, key)}"


def delete_llm_key_for_profile(profile_id: str | None) -> None:
    """删除某个非默认档案的 key（default 不删；删除档案时调用）。"""
    pid = (profile_id or "").strip()
    if not pid or pid == DEFAULT_PROFILE_ID:
        return
    _profile_keyring_delete(pid)

    def update(data: dict) -> None:
        profiles = data.get("profiles")
        if isinstance(profiles, dict):
            profiles.pop(pid, None)

    if not secret_file_path().exists():
        return
    try:
        _write_secret_data_update(update)
    except OSError:
        pass
