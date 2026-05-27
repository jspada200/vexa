# Google Workspace (Okta SSO)

Use platform **`okta_google_workspace`** when the bot must sign in to Google through **Okta** (Google sign-in → Okta identifier/password → optional TOTP) before opening the Meet link. In-meeting behavior matches **`google_meet`** (admission, transcription, interactive bots).

For meetings without this SSO flow, use **`google_meet`**. See [Google Meet](./google-meet.md).

> **Security:** Do not put passwords or TOTP secrets in API bodies or in `BOT_CONFIG` in production. Use environment variables or Kubernetes Secrets as described below.

## Native meeting ID

Same as Google Meet:

- URL: `https://meet.google.com/abc-defg-hij`
- `native_meeting_id`: `abc-defg-hij`

See [Meeting links & IDs](../meeting-ids.md).

## API example

```bash
curl -X POST "$API_BASE/bots" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: $API_KEY" \
  -d '{
    "platform": "okta_google_workspace",
    "native_meeting_id": "abc-defg-hij"
  }'
```

## Credentials (environment)

| Variable | Required | Description |
|----------|----------|-------------|
| `GOOGLE_WORKSPACE_USERNAME` | Yes | Google / Okta username |
| `GOOGLE_WORKSPACE_PASSWORD` | Yes | Password |
| `GOOGLE_WORKSPACE_MFA_SECRET` | No | Base32 TOTP secret if MFA is required |

The bot merges these at startup from the process environment. Optional `credentials` in `BOT_CONFIG` exists for local testing only.

## Local development

Okta bots join **HTTPS** Meet/Okta pages and require **`WHISPER_LIVE_URL=wss://...`**. Default `make up` uses plain `ws://` and is for `google_meet` / Teams / Zoom only.

1. Follow [Local WhisperLive TLS (WSS)](../local-whisperlive-tls.md): mkcert certs in `docker/certs/`, `BOT_CA_CERT_HOST_PATH` in `.env`.
2. Start with **`make up-tls`** (not `make up`).
3. Run **`make test-okta`** after `make build-bot-image` if you changed bot code.

If you start Okta on `make up`, the bot exits immediately with an error pointing at the TLS doc.

## Where secrets go (how you run Vexa)

### Docker Compose (default: Docker socket orchestrator)

- Set `GOOGLE_WORKSPACE_*` on the **bot-manager** service (or env file used by Compose). Bot-manager passes them into each **bot container** for `okta_google_workspace`.
- See [Deployment guide](../deployment.mdx) and root [README.md](../../README.md).

### Kubernetes (`ORCHESTRATOR=kubernetes`)

- Set **`BOT_GOOGLE_WORKSPACE_SECRET_NAME`** on bot-manager; Secret must live in the bot pod namespace with keys `GOOGLE_WORKSPACE_USERNAME`, `GOOGLE_WORKSPACE_PASSWORD`, optional `GOOGLE_WORKSPACE_MFA_SECRET`.

### Vexa Lite / process (`ORCHESTRATOR=process`)

- Set `GOOGLE_WORKSPACE_*` on the **Lite container** (or host). Child bot processes inherit the environment.
- See [Vexa Lite Deployment](../vexa-lite-deployment.mdx), [`docker/lite/README.md`](../../docker/lite/README.md), and [vexa-lite-deploy](https://github.com/Vexa-ai/vexa-lite-deploy) for platform-specific deploys.

### Manual bot / dev

- See [`services/vexa-bot/README.md`](../../services/vexa-bot/README.md) for `BOT_CONFIG` and `docker run` examples; pass credentials via `-e` when possible.

### Nomad

- Credential injection is not built into the Nomad orchestrator path; extend your job spec to supply the same env vars.

## Related

- [Google Meet](./google-meet.md)
- [Security](../security.md)
- [Vexa bot README](../../services/vexa-bot/README.md)
- [Local WhisperLive TLS (WSS)](../local-whisperlive-tls.md)
