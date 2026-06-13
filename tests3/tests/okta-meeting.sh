#!/usr/bin/env bash
# Okta Google Workspace bot: schema, toggle, and credential env forwarding
# Covers: platform validation, OKTA_BOTS_ENABLED gate, GOOGLE_WORKSPACE_* injection
source "$(dirname "$0")/../lib/common.sh"

GATEWAY_URL=$(state_read gateway_url)
API_TOKEN=$(state_read api_token)

echo ""
echo "  okta-meeting"
echo "  ──────────────────────────────────────────────"

# ── 1. Passcode rejected for okta_google_workspace ──
echo "  validating passcode rejection..."
http_post "$GATEWAY_URL/bots" \
  '{"platform":"okta_google_workspace","native_meeting_id":"abc-defg-hij","passcode":"1234","bot_name":"Okta Passcode Test","automatic_leave":{"no_one_joined_timeout":30000}}' \
  "$API_TOKEN" >/dev/null
PASSCODE_CODE=$(http_code)
if [ "$PASSCODE_CODE" = "422" ]; then
  pass "schema: passcode rejected for okta_google_workspace (HTTP 422)"
else
  fail "schema: expected 422 for passcode on okta platform, got HTTP $PASSCODE_CODE"
fi

# ── 2. Detect OKTA_BOTS_ENABLED from meeting-api container ──
OKTA_ENABLED="false"
MEETING_API_CONTAINER=$(docker ps --format '{{.Names}}' 2>/dev/null | grep -E 'meeting-api' | head -1 || true)
if [ -n "$MEETING_API_CONTAINER" ]; then
  OKTA_ENABLED=$(docker exec "$MEETING_API_CONTAINER" printenv OKTA_BOTS_ENABLED 2>/dev/null | tr '[:upper:]' '[:lower:]' || echo "false")
fi
[ -z "$OKTA_ENABLED" ] && OKTA_ENABLED="false"

if [ "$OKTA_ENABLED" = "true" ]; then
  echo "  OKTA_BOTS_ENABLED=true — checking credential forwarding..."

  http_post "$GATEWAY_URL/bots" \
    '{"platform":"okta_google_workspace","native_meeting_id":"okta-env-test","bot_name":"Okta Env Test","automatic_leave":{"no_one_joined_timeout":30000}}' \
    "$API_TOKEN" >/dev/null
  CREATE_CODE=$(http_code)

  if [ "$CREATE_CODE" != "201" ]; then
    fail "create: expected HTTP 201 with OKTA_BOTS_ENABLED=true, got HTTP $CREATE_CODE"
  else
    pass "create: okta_google_workspace bot accepted (HTTP 201)"
    sleep 8
    OKTA_CONTAINER=$(find_bot_pod "")

    if [ -n "$OKTA_CONTAINER" ]; then
      ENV_CHECK=$(pod_exec "$OKTA_CONTAINER" printenv 2>/dev/null | python3 -c "
import sys
lines = sys.stdin.read().splitlines()
keys = {k.split('=', 1)[0]: (k.split('=', 1)[1] if '=' in k else '') for k in lines if '=' in k}
required = ['GOOGLE_WORKSPACE_USERNAME', 'GOOGLE_WORKSPACE_PASSWORD']
missing = [k for k in required if not keys.get(k, '').strip()]
if missing:
    print('FAIL:missing:' + ','.join(missing))
else:
    mfa = keys.get('GOOGLE_WORKSPACE_MFA_SECRET', '')
    print('PASS:username=' + keys['GOOGLE_WORKSPACE_USERNAME'][:3] + '***' + (' mfa=set' if mfa.strip() else ''))
" 2>/dev/null)

      if echo "$ENV_CHECK" | grep -q "^PASS:"; then
        pass "credentials: GOOGLE_WORKSPACE_* forwarded to bot container"
      else
        fail "credentials: $ENV_CHECK"
      fi

      BOT_PLATFORM=$(pod_exec "$OKTA_CONTAINER" printenv BOT_CONFIG 2>/dev/null | python3 -c "
import sys,json
try: print(json.load(sys.stdin).get('platform',''))
except: print('')
" 2>/dev/null)
      if [ "$BOT_PLATFORM" = "okta_google_workspace" ]; then
        pass "BOT_CONFIG: platform=okta_google_workspace"
      else
        fail "BOT_CONFIG: expected platform okta_google_workspace, got '$BOT_PLATFORM'"
      fi
    else
      fail "no bot container found after okta spawn"
    fi

    curl -sf -X DELETE "$GATEWAY_URL/bots/okta_google_workspace/okta-env-test" \
      -H "X-API-Key: $API_TOKEN" > /dev/null 2>&1 || true
    sleep 5
  fi
else
  echo "  OKTA_BOTS_ENABLED!=true — checking toggle gate..."

  http_post "$GATEWAY_URL/bots" \
    '{"platform":"okta_google_workspace","native_meeting_id":"okta-gate-test","bot_name":"Okta Gate Test","automatic_leave":{"no_one_joined_timeout":30000}}' \
    "$API_TOKEN" >/dev/null
  GATE_CODE=$(http_code)

  if [ "$GATE_CODE" = "403" ]; then
    pass "toggle: okta_google_workspace rejected when OKTA_BOTS_ENABLED=false (HTTP 403)"
  else
    fail "toggle: expected HTTP 403 when disabled, got HTTP $GATE_CODE"
  fi
fi

echo ""
