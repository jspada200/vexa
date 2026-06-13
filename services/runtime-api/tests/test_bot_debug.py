"""Tests for bot debug screenshot bind-mount wiring."""

from runtime_api.bot_debug import apply_bot_debug_config


def test_apply_bot_debug_skips_non_browser_profiles():
    env: dict[str, str] = {}
    mounts: list[str] = []
    apply_bot_debug_config("agent", env, mounts)
    assert env == {}
    assert mounts == []


def test_apply_bot_debug_forwards_debug_flag(monkeypatch):
    monkeypatch.setenv("VEXA_BOT_DEBUG", "1")
    env: dict[str, str] = {}
    mounts: list[str] = []
    apply_bot_debug_config("meeting", env, mounts)
    assert env["VEXA_BOT_DEBUG"] == "1"
    assert mounts == []


def test_apply_bot_debug_bind_mount_absolute_path(monkeypatch):
    monkeypatch.setenv("BOT_DEBUG_SCREENSHOT_HOST_PATH", "/tmp/vexa-debug-shots")
    monkeypatch.setenv("BOT_DEBUG_SCREENSHOT_CONTAINER_PATH", "/tmp/vexa-bot-debug")
    env: dict[str, str] = {}
    mounts: list[str] = []
    apply_bot_debug_config("meeting", env, mounts)
    assert mounts == ["/tmp/vexa-debug-shots:/tmp/vexa-bot-debug:rw"]
    assert env["VEXA_BOT_DEBUG_DIR"] == "/tmp/vexa-bot-debug"
    assert env["VEXA_BOT_DEBUG"] == "1"


def test_apply_bot_debug_rejects_relative_host_path(monkeypatch):
    monkeypatch.setenv("BOT_DEBUG_SCREENSHOT_HOST_PATH", "debug-bot-screenshots")
    env: dict[str, str] = {}
    mounts: list[str] = []
    apply_bot_debug_config("meeting", env, mounts)
    assert mounts == []
    assert "VEXA_BOT_DEBUG_DIR" not in env
