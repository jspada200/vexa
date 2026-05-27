# Local WhisperLive TLS (WSS)

Use this guide when running **`okta_google_workspace`** bots locally with Docker Compose. Default `make up` keeps plain `ws://` WhisperLive and does **not** start Caddy.

## When you need this

- Platform **`okta_google_workspace`** only (Google Meet + Okta SSO).
- Standard **`google_meet`**, Teams, and Zoom on local Compose do **not** need TLS.

## Why

- Meet and Okta run in **HTTPS** tabs; the browser blocks `ws://` WhisperLive as mixed content.
- Chrome flags like `--ignore-certificate-errors` break Google/Okta login detection.
- Fix: **`wss://`** to an internal Caddy sidecar plus a **trusted dev CA** (mkcert) in the bot container.

## Architecture

```text
Bot browser (HTTPS Meet/Okta)
    → wss://whisperlive-tls/ws
        → Caddy (whisperlive-tls:443, TLS)
            → whisperlive:9090 (unchanged service name)
```

## Prerequisites

- [mkcert](https://github.com/FiloSottile/mkcert) and Docker Compose
- Repo cloned; `make build-bot-image` when you change bot code

## One-time setup

1. Install mkcert and trust the local CA:

   ```bash
   brew install mkcert nss   # macOS; use your OS package manager elsewhere
   mkcert -install
   ```

2. Generate certs for the Compose hostname:

   ```bash
   mkdir -p docker/certs
   mkcert -cert-file docker/certs/whisperlive.pem \
          -key-file docker/certs/whisperlive-key.pem whisperlive-tls
   ```

3. Add to `.env` (not committed):

   ```bash
   BOT_CA_CERT_HOST_PATH="$(mkcert -CAROOT)/rootCA.pem"
   ```

   Also set `GOOGLE_WORKSPACE_*` for Okta (see [Google Workspace (Okta SSO)](platforms/google-workspace-okta.md)).

## Start the stack

```bash
make up-tls          # not make up
make build-bot-image # after bot image changes
```

This starts **`whisperlive-tls`** (Caddy) and sets `WHISPER_LIVE_URL=wss://whisperlive-tls/ws` on bot-manager.

## Verify

1. `docker compose ps` — `whisperlive-tls` is running.
2. Bot logs: `[WhisperLiveReachability]` succeeds against `whisperlive-tls`.
3. `make test-okta MEETING_ID=...` — Okta login completes, WebSocket connects, transcripts arrive.

## Stop / revert to default

```bash
make down
make up    # ws:// again; no Caddy
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|--------|----------------|-----|
| Bot exits: `requires WHISPER_LIVE_URL=wss://` | Used `make up` for Okta | `make up-tls` |
| TLS / cert errors in bot | Missing or wrong `BOT_CA_CERT_HOST_PATH` | Absolute path to mkcert `rootCA.pem`; restart bot-manager |
| `whisperlive-tls` not in `docker ps` | Forgot TLS overlay | `make up-tls` |
| WebSocket fails, Caddy up | Certs missing or wrong hostname | Regenerate with `mkcert ... whisperlive-tls` |
| Mixed content on `google_meet` | Accidentally on TLS path | Use `make up` for non-Okta platforms |

## Related

- [Google Workspace (Okta SSO)](platforms/google-workspace-okta.md)
- [Deployment](deployment.mdx)
- [Vexa bot README](../services/vexa-bot/README.md)
