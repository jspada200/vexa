#!/usr/bin/env bash
# Compile vexa-bot core/src → dist/ using the bot image's node_modules (no full image rebuild).
# Pair with BOT_DEV_DIST_MOUNT in .env for fast bot iteration.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE="$ROOT/core"
IMAGE="${BROWSER_IMAGE:-vexaai/vexa-bot:latest}"

mkdir -p "$CORE/dist"

echo "Building dist/ via $IMAGE (src bind-mount, image node_modules) ..."
docker run --rm --platform linux/amd64 \
  -v "$CORE/src:/app/vexa-bot/core/src:ro" \
  -v "$CORE/dist:/app/vexa-bot/core/dist" \
  -v "$CORE/tsconfig.json:/app/vexa-bot/core/tsconfig.json:ro" \
  -v "$CORE/build-browser-utils.js:/app/vexa-bot/core/build-browser-utils.js:ro" \
  -w /app/vexa-bot/core \
  "$IMAGE" \
  sh -c "./node_modules/.bin/tsc && cp -r src/services/hallucinations dist/services/hallucinations && node build-browser-utils.js"
echo "dist/ ready at $CORE/dist"
