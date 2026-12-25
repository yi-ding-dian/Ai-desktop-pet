"""任务页顶部切换 LLM 配置/模型内部端点单测（2026-12-25）。

覆盖：鉴权 / 未装配 settings / 参数校验 / 切模型 / 切配置 / 切换模型 + 写盘 + runtime 热更；
以及 /internal/llm-status 返回配置档案列表与当前档案（不含 Key 明文）。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from backend.application.runtime import Runtime
from backend.application.settings_service import SettingsService
from backend.interfaces.ws.server import create_app
from backend.shared import secrets
from backend.shared.config import AppConfig, load_config

_INTERNAL = "internal-token-for-test"
_HEADER = {"X-Pet-Internal-Token": _INTERNAL}


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setenv("PET_DATA_DIR", str(tmp_path))
    monkeypatch.delenv(secrets.ENV_KEY_NAME, raising=False)
    monkeypatch.setattr(secrets, "_keyring_get", lambda: None)
    monkeypatch.setattr(secrets, "_keyring_set", lambda key: False)
    monkeypatch.setattr(secrets, "_profile_keyring_get", lambda profile_id: None)
    monkeypatch.setattr(secrets, "_profile_keyring_set", lambda profile_id, key: False)
    monkeypatch.setattr(secrets, "_profile_keyring_delete", lambda profile_id: None)
    runtime = Runtime(AppConfig())
    config_path = tmp_path / "config.toml"
    settings = SettingsService(runtime=runtime, config_path=config_path)
    return {
        "runtime": runtime,
        "settings": settings,
        "config_path": config_path,
        "client": TestClient(
            create_app(
                dispatcher=object(),  # type: ignore[arg-type]
                app_version="test",
                internal_token=_INTERNAL,
                settings=settings,
            )
        ),
    }


def _client_without_settings() -> TestClient:
    return TestClient(
        create_app(dispatcher=object(), app_version="test", internal_token=_INTERNAL)  # type: ignore[arg-type]
    )


def test_rejects_missing_token(env: dict[str, Any]) -> None:
    client: TestClient = env["client"]
    assert client.post("/internal/llm-switch", json={"model": "m"}).status_code == 403


def test_503_when_settings_not_wired() -> None:
    resp = _client_without_settings().post(
        "/internal/llm-switch", json={"model": "m"}, headers=_HEADER
    )
    assert resp.status_code == 503


def test_rejects_bad_payload(env: dict[str, Any]) -> None:
    client: TestClient = env["client"]
    assert client.post("/internal/llm-switch", json={}, headers=_HEADER).status_code == 400
    assert (
        client.post("/internal/llm-switch", json={"model": "  "}, headers=_HEADER).status_code
        == 400
    )
    assert (
        client.post(
            "/internal/llm-switch", json={"profileId": " "}, headers=_HEADER
        ).status_code
        == 400
    )
    unknown = client.post(
        "/internal/llm-switch", json={"profileId": "missing"}, headers=_HEADER
    )
    assert unknown.status_code == 400
    assert unknown.json()["ok"] is False


def test_switch_model_updates_config_and_runtime(env: dict[str, Any]) -> None:
    client: TestClient = env["client"]
    runtime: Runtime = env["runtime"]
    config_path: Path = env["config_path"]

    body = client.post(
        "/internal/llm-switch", json={"model": "deepseek-v4-pro"}, headers=_HEADER
    ).json()
    assert body == {"ok": True, "activeProfile": "default", "model": "deepseek-v4-pro"}
    saved = load_config(config_path)
    assert saved.llm.model == "deepseek-v4-pro"
    assert saved.llm.profiles[0].model == "deepseek-v4-pro"
    assert runtime.llm.current._model == "deepseek-v4-pro"  # noqa: SLF001


def test_switch_profile_and_model(env: dict[str, Any]) -> None:
    import asyncio

    client: TestClient = env["client"]
    settings: SettingsService = env["settings"]
    runtime: Runtime = env["runtime"]
    config_path: Path = env["config_path"]

    # 先准备两个档案（default + p2）
    asyncio.run(
        settings.apply_patch(
            {
                "llm": {
                    "profiles": [
                        {
                            "id": "default",
                            "name": "默认配置",
                            "base_url": "https://api.deepseek.com/v1",
                            "model": "deepseek-flash",
                        },
                        {
                            "id": "p2",
                            "name": "公司的",
                            "base_url": "http://192.168.0.8:3000/v1",
                            "model": "qwen-plus",
                        },
                    ],
                    "active_profile": "default",
                    "base_url": "https://api.deepseek.com/v1",
                    "model": "deepseek-flash",
                }
            }
        )
    )

    # 只切 active_profile（不带 profiles/主字段）：目标档案字段不能被旧主字段覆盖
    body = client.post(
        "/internal/llm-switch", json={"profileId": "p2"}, headers=_HEADER
    ).json()
    assert body["ok"] is True
    assert body["activeProfile"] == "p2"
    assert body["model"] == "qwen-plus"
    saved = load_config(config_path)
    assert saved.llm.active_profile == "p2"
    assert saved.llm.base_url == "http://192.168.0.8:3000/v1"
    assert saved.llm.model == "qwen-plus"
    assert runtime.llm.current._model == "qwen-plus"  # noqa: SLF001

    # 切配置 + 同时换模型：写回该档案
    body = client.post(
        "/internal/llm-switch",
        json={"profileId": "p2", "model": "qwen-max"},
        headers=_HEADER,
    ).json()
    assert body["ok"] is True and body["model"] == "qwen-max"
    saved = load_config(config_path)
    p2 = next(p for p in saved.llm.profiles if p.id == "p2")
    assert p2.model == "qwen-max"
    assert p2.base_url == "http://192.168.0.8:3000/v1"


def test_llm_status_lists_profiles(env: dict[str, Any]) -> None:
    import asyncio

    client: TestClient = env["client"]
    settings: SettingsService = env["settings"]
    secrets.set_llm_key_for_profile("default", "sk-default-key-12345678")
    asyncio.run(settings.apply_patch({"llm": {"api_key": "sk-default-key-12345678"}}))
    asyncio.run(
        settings.apply_patch(
            {
                "llm": {
                    "profiles": [
                        {
                            "id": "default",
                            "name": "默认配置",
                            "base_url": "https://api.deepseek.com/v1",
                            "model": "deepseek-flash",
                        },
                        {
                            "id": "p2",
                            "name": "公司的",
                            "base_url": "http://192.168.0.8:3000/v1",
                            "model": "qwen-plus",
                        },
                    ],
                    "active_profile": "default",
                    "base_url": "https://api.deepseek.com/v1",
                    "model": "deepseek-flash",
                }
            }
        )
    )
    body = client.get("/internal/llm-status", headers=_HEADER).json()
    assert body["activeProfile"] == "default"
    assert body["baseUrl"] == "https://api.deepseek.com/v1"
    profiles = {item["id"]: item for item in body["profiles"]}
    assert profiles["default"]["configured"] is True
    assert profiles["p2"]["configured"] is False  # 还没填 Key
    assert profiles["p2"]["name"] == "公司的"
    assert profiles["p2"]["baseUrl"] == "http://192.168.0.8:3000/v1"
    # 不泄露明文 Key
    assert "sk-default-key-12345678" not in str(body)
