import * as net from "net";
import { lookup } from "dns/promises";
import { log } from "../utils";

/**
 * Verifies the bot container can open a TCP connection to the host:port implied by
 * WHISPER_LIVE_URL (same target the in-page WebSocket uses). Logs DNS + success/failure.
 */
export async function logWhisperLiveReachabilityFromEnv(): Promise<void> {
  const raw = process.env.WHISPER_LIVE_URL?.trim();
  if (!raw) {
    log("[WhisperLiveReachability] WHISPER_LIVE_URL not set; skipping TCP check.");
    return;
  }

  let hostname: string;
  let port: number;
  try {
    const normalized = raw.replace(/^ws/i, "http");
    const u = new URL(normalized);
    hostname = u.hostname;
    const explicit = u.port;
    if (explicit) {
      port = parseInt(explicit, 10);
    } else {
      port = u.protocol === "https:" ? 443 : 80;
    }
  } catch (e: any) {
    log(
      `[WhisperLiveReachability] Cannot parse WHISPER_LIVE_URL: ${e?.message || e} (raw=${JSON.stringify(raw)})`
    );
    return;
  }

  log(
    `[WhisperLiveReachability] Checking TCP to ${hostname}:${port} (same host/port as env WHISPER_LIVE_URL=${raw})...`
  );

  try {
    const records = await lookup(hostname, { all: true });
    const summary = records.map((r) => `${r.family === 4 ? "A" : "AAAA"} ${r.address}`).join(", ");
    log(`[WhisperLiveReachability] DNS ${hostname} -> ${summary}`);
  } catch (e: any) {
    log(`[WhisperLiveReachability] DNS lookup failed for ${hostname}: ${e?.message || e}`);
    return;
  }

  await new Promise<void>((resolve) => {
    const socket = net.connect({ host: hostname, port });
    const done = (msg: string) => {
      socket.removeAllListeners();
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      log(msg);
      resolve();
    };

    socket.setTimeout(8000);

    socket.once("connect", () => {
      done(
        `[WhisperLiveReachability] OK: TCP connected to ${hostname}:${port} (bot container can reach WhisperLive at this address)`
      );
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      done(
        `[WhisperLiveReachability] FAIL: TCP error ${err.code || ""} ${err.message} (target ${hostname}:${port})`
      );
    });

    socket.once("timeout", () => {
      done(`[WhisperLiveReachability] FAIL: TCP timeout 8s (target ${hostname}:${port})`);
    });
  });
}
