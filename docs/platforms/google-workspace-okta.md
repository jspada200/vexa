# Google Workspace (Okta SSO)

See the published doc: [Google Workspace (Okta SSO)](./google-workspace-okta.mdx).

Use platform **`okta_google_workspace`** when the bot must sign in through Okta before joining Google Meet.

Quick setup:

1. In `.env`: `OKTA_BOTS_ENABLED=true`, `GOOGLE_WORKSPACE_USERNAME`, `GOOGLE_WORKSPACE_PASSWORD`, optional `GOOGLE_WORKSPACE_MFA_SECRET`.
2. `make all`
3. `POST /bots` with `"platform": "okta_google_workspace"` or `make test-okta MEETING_ID=abc-defg-hij`

Credentials are forwarded from meeting-api into bot containers via environment variables — never in the API body or `BOT_CONFIG`.
