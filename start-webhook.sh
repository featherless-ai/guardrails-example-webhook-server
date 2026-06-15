#!/usr/bin/env bash
#
# start-webhook.sh — run the example webhook server AND expose it with ngrok,
# then PRINT the public URL to register with the shim. (You paste that URL into
# the shim's webhook config — see README.md "Wire it together", step 3.)
#
# The allow/deny decisions and the signing secret are hardcoded in
# webhook-server.ts — edit the SETTINGS block there to change behavior.
#
# Env this script reads:
#   NGROK_DOMAIN  (unset) a reserved ngrok domain to pin the tunnel to, e.g.
#                 URL is fixed across runs, so webhook-config.json is written
#                 once. Unset = ngrok assigns a random URL we discover at runtime.
# Ctrl-C tears both down.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Must match the PORT hardcoded in webhook-server.ts.
PORT=3000

# Optional reserved domain. Accept it with or without a scheme / trailing slash;
# we want the bare host so we can both pass it to ngrok and build the https URL.
NGROK_DOMAIN="${NGROK_DOMAIN:-}"
NGROK_DOMAIN="${NGROK_DOMAIN#https://}"
NGROK_DOMAIN="${NGROK_DOMAIN#http://}"
NGROK_DOMAIN="${NGROK_DOMAIN%/}"

if ! command -v ngrok >/dev/null 2>&1; then
  cat >&2 <<'EOF'
✖ ngrok is not installed. Install it, then re-run:
    macOS:   brew install ngrok
    other:   https://ngrok.com/download
  One-time auth (free account at ngrok.com):
    ngrok config add-authtoken <your-token>
EOF
  exit 1
fi

TSX="$HERE/node_modules/.bin/tsx"
if [ ! -x "$TSX" ]; then
  echo "✖ tsx not found at $TSX — run 'npm install' in $HERE first." >&2
  exit 1
fi

NGROK_LOG="${TMPDIR:-/tmp}/ngrok-sample.log"
PIDS=()
cleanup() {
  echo; echo "── stopping webhook + ngrok ──"
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
}
trap cleanup INT TERM EXIT

echo "▶ webhook server  http://127.0.0.1:$PORT/webhook   (decisions set in webhook-server.ts)"
"$TSX" "$HERE/webhook-server.ts" &
PIDS+=("$!")

if [ -n "$NGROK_DOMAIN" ]; then
  # Reserved domain: pin the tunnel to it. The public URL is known up front, so
  # there's nothing to discover. (Watch the inspector/log if the tunnel doesn't
  # come up — e.g. the domain isn't reserved on this account.)
  echo "▶ ngrok http --url=$NGROK_DOMAIN $PORT   (inspector: http://127.0.0.1:4040, log: $NGROK_LOG)"
  ngrok http --url="$NGROK_DOMAIN" "$PORT" --log stdout >"$NGROK_LOG" 2>&1 &
  PIDS+=("$!")
  PUBLIC_URL="https://$NGROK_DOMAIN"
else
  # No reserved domain: ngrok assigns a random URL. It exposes a local API once
  # it's up, so poll that to read the https tunnel's public URL.
  echo "▶ ngrok http $PORT   (inspector: http://127.0.0.1:4040, log: $NGROK_LOG)"
  ngrok http "$PORT" --log stdout >"$NGROK_LOG" 2>&1 &
  PIDS+=("$!")

  PUBLIC_URL=""
  for _ in $(seq 1 40); do
    PUBLIC_URL="$(curl -s http://127.0.0.1:4040/api/tunnels 2>/dev/null \
      | grep -o '"public_url":"https://[^"]*"' | head -1 | cut -d'"' -f4 || true)"
    [ -n "$PUBLIC_URL" ] && break
    sleep 0.5
  done
fi

if [ -z "$PUBLIC_URL" ]; then
  echo "✖ couldn't read the ngrok public URL from http://127.0.0.1:4040 — check $NGROK_LOG" >&2
else
  cat <<EOF

──────────────────────────────────────────────────────────────────────────────
 PUBLIC WEBHOOK URL  →  $PUBLIC_URL/webhook
──────────────────────────────────────────────────────────────────────────────
 Register it so the shim calls your guard. For the local-store shim, write
 webhook-config.json in this folder:

   {
     "config": {
       "url": "$PUBLIC_URL/webhook",
       "enabled": true,
       "signing_secret": null,
       "updated_at": "2026-01-01T00:00:00Z"
     }
   }

 Then start the shim pointed at it + real Featherless (README step 2), and run
 the client. Ctrl-C here stops the webhook server and ngrok.
──────────────────────────────────────────────────────────────────────────────
EOF
fi

wait
