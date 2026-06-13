"""Optional debug screenshot bind-mount + env forwarding for meeting bots."""

from __future__ import annotations

import logging
import os

logger = logging.getLogger("runtime_api.bot_debug")

_BROWSER_PROFILES = frozenset({"meeting", "browser-session"})


def apply_bot_debug_config(
    profile: str,
    env: dict[str, str],
    mounts: list[str],
) -> None:
    """Bind host screenshot dir and forward VEXA_BOT_DEBUG* into ephemeral bot containers."""
    if profile not in _BROWSER_PROFILES:
        return

    debug_shot_host = os.getenv("BOT_DEBUG_SCREENSHOT_HOST_PATH", "").strip()
    debug_shot_container = (
        os.getenv("BOT_DEBUG_SCREENSHOT_CONTAINER_PATH", "/tmp/vexa-bot-debug").strip()
        or "/tmp/vexa-bot-debug"
    )
    vexa_debug = os.getenv("VEXA_BOT_DEBUG", "").strip().lower()
    debug_steps_enabled = vexa_debug in ("1", "true", "yes")

    if debug_shot_host:
        if not os.path.isabs(debug_shot_host):
            logger.warning(
                "BOT_DEBUG_SCREENSHOT_HOST_PATH must be an absolute path for Docker bind mounts; "
                "got %r. Skipping screenshot bind.",
                debug_shot_host,
            )
        else:
            mount = f"{debug_shot_host}:{debug_shot_container}:rw"
            if mount not in mounts and not any(
                m.endswith(f":{debug_shot_container}:rw") or m.endswith(f":{debug_shot_container}")
                for m in mounts
            ):
                mounts.append(mount)
            env["VEXA_BOT_DEBUG_DIR"] = debug_shot_container
            debug_steps_enabled = True
            logger.info(
                "Bot debug screenshots: bind host %s -> container %s",
                debug_shot_host,
                debug_shot_container,
            )

    if debug_steps_enabled:
        env["VEXA_BOT_DEBUG"] = "1"
        logger.info("Bot container: VEXA_BOT_DEBUG=1 (structured URL/target/screenshot logs enabled)")
