#!/bin/bash
# Invite flow smoke test — full prod-mode onboarding via OAuth.
#
# Tests the REAL onboarding flow:
#   1. Start server in prod mode (OAuth enabled)
#   2. Sender logs in via `getriff login` (opens browser → Google/GitHub OAuth)
#   3. Sender DMs the recipient → triggers invite creation + email
#   4. Script prints the invite landing page URL
#   5. YOU open it in a browser → click "Sign in with Google/GitHub"
#   6. Script verifies the invite was claimed
#
# Usage:
#   bash test/invite-smoke.sh <recipient-email>
#
# Requires in .env or environment:
#   RESEND_API_KEY          — for sending the invite email
#   GOOGLE_CLIENT_ID        — enables prod auth mode
#   GOOGLE_CLIENT_SECRET    — for Google OAuth federation
#
# Optional:
#   GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET — enables GitHub as a second IdP
#
# Backs up and restores all config files that `getriff login` touches,
# so you can safely test the full onboarding without losing your real setup.

set -e

RECIPIENT="${1:?Usage: bash test/invite-smoke.sh <recipient-email>}"
TEST_DIR="/tmp/riff-invite-test"
BACKUP_DIR="/tmp/riff-invite-backup-$$"
PORT=3199
BASE="http://localhost:$PORT"

# Load .env if present, but don't overwrite existing env vars
if [ -f .env ]; then
  while IFS='=' read -r key value; do
    [[ -z "$key" || "$key" =~ ^# ]] && continue
    # Strip surrounding quotes (double or single)
    value="${value#\"}" ; value="${value%\"}"
    value="${value#\'}" ; value="${value%\'}"
    if [ -z "${!key}" ] && [ -n "$value" ]; then
      export "$key=$value"
    fi
  done < .env
fi

# --- Preflight checks ---
missing=()
[ -z "$RESEND_API_KEY" ] && missing+=("RESEND_API_KEY")
[ -z "$GOOGLE_CLIENT_ID" ] && missing+=("GOOGLE_CLIENT_ID")
[ -z "$GOOGLE_CLIENT_SECRET" ] && missing+=("GOOGLE_CLIENT_SECRET")
if [ ${#missing[@]} -gt 0 ]; then
  echo "ERROR: Missing required env vars: ${missing[*]}"
  echo "Export them or add to .env"
  exit 1
fi

# --- Backup all files that `getriff login` modifies ---
# getriff login normalizes "localhost:3199" → hostname "localhost" via new URL().
# Prod creds live at ~/.riff/keys/app.getriff.org/ — no collision.
# But getriff login rewrites agent configs to point at the test server,
# so we must back up and restore those.
FILES_TO_BACKUP=(
  "$HOME/.riff/keys/localhost/credentials.json"
  "$HOME/.claude.json"
  "$HOME/.claude/settings.json"
  "$HOME/.gemini/settings.json"
  "$HOME/.codex/config.toml"
)

mkdir -p "$BACKUP_DIR"
echo "--- Backing up config files ---"
for f in "${FILES_TO_BACKUP[@]}"; do
  if [ -f "$f" ]; then
    rel="${f#$HOME/}"
    mkdir -p "$BACKUP_DIR/$(dirname "$rel")"
    cp "$f" "$BACKUP_DIR/$rel"
    echo "  saved $f"
  fi
done

restore_config() {
  echo ""
  echo "--- Restoring config files ---"
  for f in "${FILES_TO_BACKUP[@]}"; do
    rel="${f#$HOME/}"
    if [ -f "$BACKUP_DIR/$rel" ]; then
      mkdir -p "$(dirname "$f")"
      cp "$BACKUP_DIR/$rel" "$f"
      echo "  restored $f"
    fi
  done
  rm -rf "$BACKUP_DIR"
  echo "--- Done ---"
}

trap "kill $SERVER_PID 2>/dev/null; wait $SERVER_PID 2>/dev/null; restore_config" EXIT

# === STEP 1: Clean slate ===
echo ""
echo "=== STEP 1: Starting server (prod mode, OAuth enabled) ==="
# Kill any leftover server on the test port from a previous run
lsof -ti :"$PORT" 2>/dev/null | xargs kill 2>/dev/null || true
rm -rf "$TEST_DIR"
mkdir -p "$TEST_DIR"

SPEC_COLLAB_DATA_DIR="$TEST_DIR" \
RIFF_PORT="$PORT" \
RIFF_BASE_URL="$BASE" \
RIFF_FROM_EMAIL="${RIFF_FROM_EMAIL:-notifications@app.getriff.org}" \
RIFF_SELF_SIGNUP=1 \
RESEND_API_KEY="$RESEND_API_KEY" \
GOOGLE_CLIENT_ID="$GOOGLE_CLIENT_ID" \
GOOGLE_CLIENT_SECRET="$GOOGLE_CLIENT_SECRET" \
GITHUB_CLIENT_ID="${GITHUB_CLIENT_ID:-}" \
GITHUB_CLIENT_SECRET="${GITHUB_CLIENT_SECRET:-}" \
npx tsx src/index.ts &
SERVER_PID=$!

for i in $(seq 1 20); do
  if curl -sf "$BASE/api/health" > /dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

if ! curl -sf "$BASE/api/health" > /dev/null 2>&1; then
  echo "ERROR: Server failed to start"
  exit 1
fi
echo "  Server ready (PID $SERVER_PID)"

# Verify auth is enabled (not dev mode)
AUTH_CFG=$(curl -sf "$BASE/api/auth/config")
HAS_GOOGLE=$(echo "$AUTH_CFG" | jq -r .googleClientId)
if [ "$HAS_GOOGLE" = "null" ]; then
  echo "ERROR: Server started in dev mode (GOOGLE_CLIENT_ID not reaching server)"
  exit 1
fi
echo "  Auth mode: prod (Google OAuth enabled)"

# === STEP 2: Sender logs in via getriff login ===
echo ""
echo "=== STEP 2: Sender login ==="
echo "  Running: getriff login localhost:$PORT"
echo "  A browser window should open. Sign in with your Google/GitHub account."
echo ""

npx getriff login "localhost:$PORT"

# Verify credentials were stored
CREDS_FILE="$HOME/.riff/keys/localhost/credentials.json"
if [ ! -f "$CREDS_FILE" ]; then
  echo "ERROR: Login did not produce credentials at $CREDS_FILE"
  exit 1
fi

ACCESS_TOKEN=$(jq -r .accessToken "$CREDS_FILE")
SENDER_EMAIL=$(jq -r .userId "$CREDS_FILE" | xargs -I{} echo "stored")
echo "  Login successful. Credentials stored."

# Verify the token works
WHOAMI=$(curl -sf "$BASE/api/dm/inbox" \
  -H "Authorization: Bearer $ACCESS_TOKEN" 2>&1) || true
if echo "$WHOAMI" | jq -e .error > /dev/null 2>&1; then
  echo "WARNING: Token may need refresh. Attempting refresh..."
  # The proxy handles refresh automatically, but for raw curl we need a fresh token.
  REFRESH_TOKEN=$(jq -r .refreshToken "$CREDS_FILE")
  DEVICE_ID=$(jq -r .deviceId "$CREDS_FILE")
  REFRESH_RESP=$(curl -sf -X POST "$BASE/oauth/token" \
    -H 'Content-Type: application/json' \
    -d "{\"grant_type\":\"refresh_token\",\"refresh_token\":\"$REFRESH_TOKEN\",\"device_id\":\"$DEVICE_ID\"}")
  ACCESS_TOKEN=$(echo "$REFRESH_RESP" | jq -r .access_token)
  if [ "$ACCESS_TOKEN" = "null" ] || [ -z "$ACCESS_TOKEN" ]; then
    echo "ERROR: Token refresh failed"
    echo "$REFRESH_RESP"
    exit 1
  fi
  echo "  Token refreshed."
fi

# === STEP 3: Send DM to trigger invite ===
echo ""
echo "=== STEP 3: Sending DM to $RECIPIENT ==="
SEND=$(curl -sf -X POST "$BASE/api/dm/send" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -d "{\"to\":\"$RECIPIENT\",\"body\":\"Hey, want to collaborate on this?\",\"intent\":\"fyi\"}")

IS_NEW=$(echo "$SEND" | jq -r .recipientIsNew)
INVITE_SENT=$(echo "$SEND" | jq -r .inviteSent)
EMAIL_SENT=$(echo "$SEND" | jq -r .inviteEmailSent)
GUIDANCE=$(echo "$SEND" | jq -r '.senderGuidance // empty')

echo "  recipientIsNew: $IS_NEW"
echo "  inviteSent:     $INVITE_SENT"
echo "  inviteEmailSent: $EMAIL_SENT"
if [ -n "$GUIDANCE" ]; then
  echo "  senderGuidance: $GUIDANCE"
fi

if [ "$INVITE_SENT" != "true" ]; then
  echo "ERROR: Invite was not created. Full response:"
  echo "$SEND" | jq .
  exit 1
fi

# === STEP 4: Extract invite token and show landing page ===
TOKEN=$(jq -r '.[0].token' "$TEST_DIR/invites/invites.json")
INVITE_EMAIL=$(jq -r '.[0].email' "$TEST_DIR/invites/invites.json")
EXPIRES=$(jq -r '.[0].expiresAt' "$TEST_DIR/invites/invites.json")

echo ""
echo "=== STEP 4: Invite created ==="
echo "  Recipient:    $INVITE_EMAIL"
echo "  Token:        ${TOKEN:0:20}..."
echo "  Expires:      $EXPIRES"
echo "  Landing page: $BASE/invite/$TOKEN"

if [ "$EMAIL_SENT" = "true" ]; then
  echo "  Email sent to $RECIPIENT — check your inbox."
else
  echo "  WARNING: Email was NOT sent. Check RESEND_API_KEY / sender domain."
fi

# Verify landing page renders correctly
echo ""
echo "--- Verifying landing page ---"
LANDING=$(curl -sf "$BASE/invite/$TOKEN")
if echo "$LANDING" | grep -q "Sign in with Google"; then
  echo "  [PASS] Landing page shows Google sign-in button"
else
  echo "  [FAIL] Landing page missing Google sign-in button"
fi
if echo "$LANDING" | grep -q "Sign in with GitHub"; then
  echo "  [PASS] Landing page shows GitHub sign-in button"
else
  echo "  [INFO] No GitHub button (GITHUB_CLIENT_ID not set?)"
fi
if echo "$LANDING" | grep -q "npx getriff setup"; then
  echo "  [FAIL] Landing page still shows legacy 'npx getriff setup' command"
else
  echo "  [PASS] No legacy setup command on landing page"
fi

# Verify bogus token returns 404
BOGUS_STATUS=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/invite/mtk_bogus")
if [ "$BOGUS_STATUS" = "404" ]; then
  echo "  [PASS] Invalid token returns 404"
else
  echo "  [FAIL] Invalid token returned $BOGUS_STATUS (expected 404)"
fi

# === STEP 5: Manual — recipient opens invite link ===
echo ""
echo "============================================="
echo "  STEP 5: MANUAL — Recipient completes OAuth"
echo "============================================="
echo ""
echo "  Open this URL in a browser:"
echo ""
echo "    $BASE/invite/$TOKEN"
echo ""
echo "  Sign in with the account whose primary email is: $RECIPIENT"
echo "  After OAuth completes, you should land on /post-auth."
echo ""
echo "  Press ENTER when done (or Ctrl+C to abort)..."
read -r

# === STEP 6: Verify invite was claimed ===
echo ""
echo "=== STEP 6: Verifying invite claim ==="
CLAIMED=$(jq -r '.[0].claimedAt' "$TEST_DIR/invites/invites.json")
if [ "$CLAIMED" != "null" ] && [ -n "$CLAIMED" ]; then
  echo "  [PASS] Invite claimed at: $CLAIMED"
else
  echo "  [FAIL] Invite was NOT claimed. claimedAt is: $CLAIMED"
  echo "  Check the server logs above for errors."
fi

# Check user was created
if [ -f "$TEST_DIR/users/users.json" ]; then
  RECIPIENT_USER=$(jq -r ".[] | select(.email == \"$(echo "$RECIPIENT" | tr '[:upper:]' '[:lower:]')\")" "$TEST_DIR/users/users.json" 2>/dev/null)
  if [ -n "$RECIPIENT_USER" ]; then
    echo "  [PASS] User record created for $RECIPIENT"
    echo "    userId: $(echo "$RECIPIENT_USER" | jq -r .userId)"
    echo "    displayName: $(echo "$RECIPIENT_USER" | jq -r .displayName)"
  else
    echo "  [WARN] No user record found in users.json for $RECIPIENT"
  fi
else
  echo "  [WARN] users.json not found — checking user-store..."
fi

# Verify the claimed invite landing page shows "already claimed"
RECLAIM=$(curl -sf "$BASE/invite/$TOKEN")
if echo "$RECLAIM" | grep -qi "already claimed"; then
  echo "  [PASS] Re-visiting invite shows 'already claimed'"
else
  echo "  [FAIL] Re-visiting invite does NOT show 'already claimed'"
fi

# === Summary ===
echo ""
echo "============================================="
echo "  SMOKE TEST COMPLETE"
echo "============================================="
echo ""
echo "  Server still running (PID $SERVER_PID). Ctrl+C to stop."
echo "  Data dir: $TEST_DIR"
echo ""

# Keep alive so you can inspect
wait $SERVER_PID
