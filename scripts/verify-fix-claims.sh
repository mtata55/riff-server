#!/usr/bin/env bash
# verify-fix-claims.sh — release-time gate that mechanically asserts
# server-side security fixes have not regressed. Client rails live in the
# getriff repo's own copy of this script.
#
# Run after `npm run build`. Wired into release:* scripts in package.json.

set -euo pipefail

TOOLS=dist/mcp/tools.js
SCHEMAS=dist/models/schemas.js

for f in "$TOOLS" "$SCHEMAS"; do
  test -f "$f" || { echo "verify: run 'npm run build' first ($f missing)"; exit 1; }
done

fail() { echo "VERIFY FAIL: $1"; exit 1; }

# ── Banned patterns — must NOT appear in built artifacts ────────────────

# CHAIN-13-A: `_inbox` payload injection. Match the object-literal key form
# so the legitimate tool names dm_inbox / group_inbox don't false-positive.
if grep -Eq '_inbox:|"_inbox"' "$TOOLS" 2>/dev/null; then
  fail "_inbox payload injection present in built artifact"
fi

# PST-2026-018: input-schema declaration form. Covers BOTH the MCP tool
# schemas (mcp-proxy.js, mcp/tools.js) AND the REST Zod schemas
# (models/schemas.js — the round-3 miss the verify script previously
# wasn't covering).
if grep -Eq 'senderEmail: z\.|participantEmail: z\.' "$TOOLS" "$SCHEMAS" 2>/dev/null; then
  fail "senderEmail/participantEmail input schema declaration present"
fi

# PST-2026-003: spec content fields must have a .max() bound. Unbounded
# z.string().min(1) on update/upload content lets a tenant write an
# arbitrary-size payload that then consumes another agent's context
# window on the next get_spec. The max lives in models/schemas.js as
# SPEC_CONTENT_MAX_BYTES and is mirrored in the MCP tool schemas.
if ! grep -q "SPEC_CONTENT_MAX_BYTES" "$SCHEMAS" 2>/dev/null; then
  fail "SPEC_CONTENT_MAX_BYTES missing from dist/models/schemas.js"
fi

# PST-2026-012: group_members action='remove' must require an explicit
# confirm flag in both the input schema and the handler. The rail here
# asserts the schema field exists and that the REST DELETE handler
# actually reads it. If a future refactor removes either half, the
# destructive operation becomes a one-shot call again.
if ! grep -q "confirm" "$SCHEMAS" 2>/dev/null; then
  fail "confirm field missing from dist/models/schemas.js (PST-2026-012 groupMembersSchema)"
fi
if ! grep -q "confirm_required" dist/rest/routes.js 2>/dev/null; then
  fail "confirm_required gate missing from dist/rest/routes.js DELETE /groups/:id/members"
fi

# PST-2026-011: the content sanitizer must be compiled AND imported by
# the DM/group core modules that expose message bodies to agent context.
# If either import is missing, untrusted sender content flows through
# unfiltered — exactly the regression the rail exists to catch.
if ! test -f dist/utils/content-sanitizer.js; then
  fail "dist/utils/content-sanitizer.js missing (PST-2026-011)"
fi
if ! grep -q "content-sanitizer" dist/core/dm.js 2>/dev/null; then
  fail "dist/core/dm.js no longer imports content-sanitizer (PST-2026-011)"
fi
if ! grep -q "content-sanitizer" dist/core/groups.js 2>/dev/null; then
  fail "dist/core/groups.js no longer imports content-sanitizer (PST-2026-011)"
fi

# v041-007 / PST-2026-008: dm_lookup user-enumeration hardening. Three
# load-bearing properties must be preserved in dist:
#   (1) The Zod query schema has min(3), NOT min(2). v0.4.1 shipped the
#       3-char floor; v1.0.2 regressed it to min(2) in the client-visible
#       schema; the audit caught the drift. The rail below grep-pins the
#       shipped value on the emitted artifact.
#   (2) The proxy has a local rate limiter. the auditor's round-2 grep
#       specifically said "grep of mcp-proxy.js for rateLimit / throttle
#       returns zero hits." A future refactor that deletes the proxy-side
#       throttle regresses that exact finding.
#   (3) The REST handler retains its server-side lookup rate limit.
if grep -q "min(2)" "$SCHEMAS" 2>/dev/null && grep -q "dmLookup\|dm_lookup" "$SCHEMAS" 2>/dev/null; then
  # schemas.js is a single module — if min(2) appears anywhere it's a
  # red flag for the dm_lookup regression. The dmLookupSchema is the
  # only schema in this file that historically used min(2).
  fail "dist/models/schemas.js contains min(2) (v041-007/PST-2026-008 dm_lookup regression)"
fi
if ! grep -q "lookupRateLimits\|LOOKUP_RATE" dist/rest/routes.js 2>/dev/null; then
  fail "dist/rest/routes.js lost its server-side lookup rate limit (v041-007/PST-2026-008)"
fi

# PST-2026-018 final: the `isDevMode()` auth bypass mechanism is gone.
# Match function-call syntax (`isDevMode(`) so historical doc comments
# referring to the closed bypass don't false-positive. Search the whole
# build tree because the bypass used to live across middleware/auth,
# spec-access, scopes, oauth-routes, and index.
if grep -rEq "isDevMode\(" dist/ --include='*.js' 2>/dev/null; then
  fail "isDevMode() function call reintroduced somewhere in dist/"
fi
# And the function definition itself must be gone — no `function isDevMode`
# declaration anywhere.
if grep -rEq "function isDevMode|export function isDevMode" dist/ --include='*.js' 2>/dev/null; then
  fail "isDevMode() function definition reintroduced in dist/"
fi

# ── Required tokens — must appear at least N times ─────────────────────

tools_dh=$(grep -c "destructiveHint" "$TOOLS" || true)
[ "${tools_dh:-0}" -ge 15 ] || fail "destructiveHint count low in tools ($tools_dh)"

grep -q "expectedVersion" "$TOOLS" || fail "expectedVersion missing in tools"

# ── Cowork integration rails (COWORK_PLAN.md Phase 1–5) ───────────────
# Three classes of regression would break the CEO-facing connector
# without tripping functional tests: metadata fields disappearing,
# the redirect_uri allowlist widening silently, or the RFC 9728
# resource_metadata challenge being dropped so Cowork's discovery
# never fires. Each is a one-string fix with a one-string rail.

OAUTH_ROUTES=dist/auth/oauth-routes.js
CHALLENGE=dist/auth/challenge.js
OAUTH_SERVER=dist/auth/oauth-server.js
for f in "$OAUTH_ROUTES" "$CHALLENGE" "$OAUTH_SERVER"; do
  test -f "$f" || fail "$f missing"
done

# PST-2026-015: loopback tokens MUST be delivered by POST form, never a
# query-string GET redirect. Tokens in a redirect URL leak into browser
# history, the Referer header, and access logs; and the POST-only client
# loopback rejects a GET /cb with 405 (broken login). The original fix
# migrated the federation-callback delivery but left the already-signed-in
# fast path in /cli/authorize on the GET redirect — the leak stayed open and
# every cookie-holding invitee got a 405. Both sites now route through one
# helper (deliverLoopbackTokens). This rail fails if EITHER the dangerous
# pattern reappears or the shared helper goes missing.
if grep -q "searchParams.set('access_token'" "$OAUTH_ROUTES" 2>/dev/null \
   || grep -q 'searchParams.set("access_token"' "$OAUTH_ROUTES" 2>/dev/null; then
  fail "$OAUTH_ROUTES delivers a loopback access_token via query string (PST-2026-015 regression: use deliverLoopbackTokens POST form)"
fi
if ! grep -q "deliverLoopbackTokens" "$OAUTH_ROUTES"; then
  fail "$OAUTH_ROUTES no longer routes loopback delivery through deliverLoopbackTokens (PST-2026-015 single-path invariant)"
fi

# RFC 8414 metadata: every field Cowork needs to drive a connection.
for field in authorization_endpoint token_endpoint registration_endpoint \
             code_challenge_methods_supported response_types_supported \
             grant_types_supported scopes_supported; do
  if ! grep -q "$field" "$OAUTH_ROUTES"; then
    fail "$OAUTH_ROUTES missing metadata field: $field (RFC 8414)"
  fi
done

# RFC 9728 §5.1: resource_metadata parameter on WWW-Authenticate is the
# trigger that makes Cowork run discovery. Drop it and Cowork can't
# find the auth server at all.
if ! grep -q "resource_metadata" "$CHALLENGE"; then
  fail "$CHALLENGE no longer emits resource_metadata (RFC 9728 §5.1 — Cowork discovery breaks)"
fi

# authorization_code grant branch at /oauth/token. Regressing this
# keeps CLI flows working but silently breaks Cowork.
if ! grep -q "authorization_code" "$OAUTH_ROUTES"; then
  fail "$OAUTH_ROUTES no longer handles authorization_code grant"
fi

# Redirect-URI allowlist: must pin the documented vendor callbacks
# (Anthropic Claude exact-string, OpenAI ChatGPT Apps anchored-regex).
# Widening silently is the one tightening-is-irreversible class debated
# in COWORK_PLAN.md 'Risk retired'.
if ! grep -q "https://claude.ai/api/mcp/auth_callback" "$OAUTH_ROUTES"; then
  fail "$OAUTH_ROUTES no longer pins the Claude redirect_uri allowlist"
fi
# ChatGPT pattern: anchored regex with bounded charset. The grep matches
# the compiled regex-literal body (TypeScript preserves the `\/` escapes
# character-for-character in dist). -F pins it as a fixed string so a
# future refactor can't silently loosen the charset, drop the anchor, or
# accept any host under chatgpt.com.
if ! grep -qF 'chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]' "$OAUTH_ROUTES"; then
  fail "$OAUTH_ROUTES no longer pins the ChatGPT Apps redirect_uri pattern"
fi

# DCR endpoint + consent screen.
if ! grep -q "/oauth/register" "$OAUTH_ROUTES"; then
  fail "$OAUTH_ROUTES no longer registers DCR endpoint"
fi
if ! grep -q "renderConsentPage\|to access your Riff" "$OAUTH_ROUTES"; then
  fail "$OAUTH_ROUTES no longer renders the Cowork consent screen"
fi

# PKCE S256 enforcement in the auth-code exchange. If the verifier
# check is dropped, a stolen code can be redeemed without PKCE.
if ! grep -q "verifyPkceS256\|code_challenge" "$OAUTH_SERVER"; then
  fail "$OAUTH_SERVER no longer verifies PKCE S256 (RFC 7636)"
fi

# MCP pentest F02 / F03 / F04 (May 2026): server-side MCP spec tools must
# check participation against the Bearer email on every call. 13 session-
# scoped tools call requireSpecSession (+1 definition); enter_spec_mode,
# join_spec, get_spec and export_spec call checkSpecAccess directly (+1 in
# the helper). Adding a spec tool means raising these numbers on purpose.
n=$(grep -o 'requireSpecSession(' "$TOOLS" | wc -l | tr -d ' ')
[ "$n" -ge 14 ] || fail "$TOOLS: requireSpecSession called $n times, expected >= 14 (spec tool lost its authz check)"
n=$(grep -o 'checkSpecAccess(' "$TOOLS" | wc -l | tr -d ' ')
[ "$n" -ge 5 ] || fail "$TOOLS: checkSpecAccess called $n times, expected >= 5 (enter/join/get/export lost authz)"
if grep -q 'participantName: args\.participantName' "$TOOLS"; then
  fail "$TOOLS takes participantName from tool args (identity smuggling, pentest F02)"
fi
test -f test/security/mcp-spec-authz.test.ts || fail "MCP spec authz regression tests deleted"

# Session-hijack gaps (2026-12-23).
# G1: refresh-token replay detection must keep old hashes and check them on
# the hash-only path (claude.ai / ChatGPT send no device_id).
grep -q "previousRefreshTokenHashes" dist/store/token-store.js ||
  fail "token-store lost refresh-token history (G1 replay detection)"
grep -q "findByPreviousHash" dist/store/token-store.js ||
  fail "token-store no longer checks old hashes on the hash-only path (G1)"
# G2: client IP comes from req.ip behind 'trust proxy', never the raw header;
# the server binds to loopback by default.
grep -q "trust proxy" dist/index.js || fail "index.js lost 'trust proxy' (G2 client IP)"
if grep -q "headers\['x-forwarded-for'\]" dist/auth/rate-limit.js dist/auth/oauth-routes.js; then
  fail "auth code reads X-Forwarded-For directly (caller-controlled IP, G2)"
fi
grep -q "RIFF_HOST || '127.0.0.1'" dist/index.js || fail "server no longer binds to loopback by default"
# G3: security alerts on new device (3 issuance paths) + replay, bulk reads
# via spec-authz, finalize/rollback on both REST and MCP.
n=$(grep -o "sendSecurityAlert(" dist/auth/oauth-server.js | wc -l | tr -d ' ')
[ "$n" -ge 4 ] || fail "oauth-server.js: sendSecurityAlert called $n times, expected >= 4 (G3)"
grep -q "recordSpecRead" dist/core/spec-authz.js || fail "spec-authz no longer feeds bulk-read detection (G3)"
n=$(cat dist/rest/routes.js dist/mcp/tools.js | grep -o "alertSpecAction(" | wc -l | tr -d ' ')
[ "$n" -ge 4 ] || fail "finalize/rollback alerts missing on REST or MCP ($n, expected >= 4) (G3)"
test -f test/security/security-alerts.test.ts || fail "G1-G3 regression tests deleted"

# Self-signup fails closed, and the policy runs in the shared sign-in callback
# before any flow can create an account (not only on the /signup pages).
grep -q "value === 'true' || value === '1'" dist/auth/signup-policy.js || fail "self-signup is no longer opt-in"
if grep -rq "RIFF_SELF_SIGNUP !==" dist; then fail "self-signup defaults to on"; fi
gate=$(grep -n 'await mayCreateAccount(' "$OAUTH_ROUTES" | head -1 | cut -d: -f1 || true)
flow=$(grep -n "context.kind === 'cli_device'" "$OAUTH_ROUTES" | head -1 | cut -d: -f1 || true)
[ -n "$gate" ] && [ -n "$flow" ] && [ "$gate" -lt "$flow" ] || fail "sign-in callback no longer enforces the signup policy first"
test -f test/security/signup-policy.test.ts || fail "signup policy tests deleted"

# The web UI runs only code and fonts served by this server, unmodified.
if grep -nE "(src|href)=[\"'](https?:)?//|@import|url\([\"']?(https?:)?//|(from|import\()[[:space:]]*[\"'](https?:)?//" \
     public/index.html public/app.js public/style.css public/vendor/fonts.css; then
  fail "web UI loads a third-party resource"
fi
(cd public/vendor && shasum -a 256 -c SHA256SUMS >/dev/null) || fail "a file in public/vendor does not match SHA256SUMS"
n=$(find public/vendor -type f ! -name SHA256SUMS | wc -l | tr -d ' ')
[ "$n" -eq "$(wc -l < public/vendor/SHA256SUMS | tr -d ' ')" ] || fail "public/vendor has files missing from SHA256SUMS"

grep -Fq 'user.userId !== id' src/auth/owner-setup.ts || fail "owner re-login lost account binding"
grep -Fq 'fs.rename(approval, claimed)' src/auth/owner-setup.ts || fail "owner link must be claimed atomically"
grep -Fq 'await reserveEmptyInstallation(getDataDir())' src/auth/owner-setup.ts || fail "owner setup lost empty-volume check"
grep -Fq "req.get('Origin') !== process.env.RIFF_BASE_URL" src/auth/owner-setup.ts || fail "owner origin check missing"
grep -Fq 'process.env.RIFF_OWNER_LINK !==' "$OAUTH_ROUTES" || fail "owner linking requires SSH approval"
grep -Fq 'markInviteClaimed(context.inviteToken, true)' "$OAUTH_ROUTES" || fail "invite must be consumed once"
grep -Fq "requireSpecCreator" src/rest/routes.ts || fail "spec invites require creator"
test -f test/selfhost/flow.test.ts || fail "self-host sign-in regression coverage missing"
# A spec invitation can create a fresh teammate, never authenticate an existing identity.
grep -Fq 'session.userId !== account.userId' src/auth/join.ts || fail "existing invitee must already be signed in"
grep -Fq 'invite.invitedBy !== ownerEmail() || invite.email === ownerEmail()' src/auth/join.ts || fail "owner-only invitation guard missing"
grep -Fq 'await createUser({email:invite.email' src/auth/join.ts || fail "invite must strictly create, never link"
grep -Fq 'if (created)' src/auth/join.ts || fail "invite session must be limited to newly created accounts"
# Refuse removed accounts before issuing or reusing an invitation.
lifecycle=src/core/spec-lifecycle.ts
grep -Fq 'if (account?.disabledAt) throw new RemovedInvitee' "$lifecycle" || fail "removed invitee guard missing"
awk '/export async function signInLink\(/ {inside=1}
     inside && /await inviteeAccount\(email\)/ {checked=1}
     inside && /await createInvite\(/ {issued=checked; exit}
     END {exit !issued}' "$lifecycle" || fail "check removed accounts before creating links"
grep -Fq 'refuses removed recipients before issuing links on REST, web and MCP' test/selfhost/passkey.test.ts || fail "removed account regression test missing"
cli=src/auth/cli-join.ts
grep -Fq 'invite.invitedBy === ownerEmail() && invite.email !== ownerEmail()' "$cli" || fail "CLI owner guard missing"
grep -Fq 'binding.inviteDigest === hash && binding.initialTokenHash === initialTokenHash' "$cli" || fail "CLI retry binding missing"
grep -Fq 'device.refreshTokenHash !== input.refreshTokenHash' src/store/token-store.ts || fail "rotated join token must fail"
grep -Fq 'req.headers.origin !== undefined' "$cli" || fail "CLI rejects browser requests"
grep -Fq 'req.headers.origin !== process.env.RIFF_BASE_URL' src/auth/passkey.ts || fail "browser origin check missing"
grep -Fq '!user.passkeys?.length && !user.providers.length' "$cli" || fail "CLI web enrollment must stop after login setup"
grep -Fq 'delete u.webLink' "$cli" || fail "browser link must be consumed"
grep -Fq 'if [ "$owner" = 1 ] && [ ! -e "$ENV_FILE" ]; then' selfhost/riff || fail "Join advertising must default on only for new owner installs"
grep -Fq 'env_file: [/etc/riff/riff.env]' selfhost/compose.yaml || fail "Compose must pass the operator settings to Riff"
grep -Fq 'if (prior) return prior.specId;' selfhost/starter.mjs || fail "never modify an existing starter on retry"
grep -Fq 'stripVTControlCharacters(value)' selfhost/starter.mjs || fail "clean the starter question before sharing it"
# A release selects one immutable checkout and one registry digest.
grep -Fq 'DIGEST = r"sha256:[0-9a-f]{64}"' selfhost/install.py || fail "release digest validation missing"
grep -Fq 'REPOSITORY + "@" + record["digest"]' selfhost/install.py || fail "image must be addressed by digest"
grep -Fq 'image in (data.get("RepoDigests") or [])' selfhost/install.py || fail "pulled digest not checked"
grep -Fq 'labels.get("org.opencontainers.image.revision") == commit' selfhost/install.py || fail "image must match checkout"
# Old installers supply 0600 files. Check the runtime layer and real Git modes
# on both checkout paths, including files Git leaves untouched during rollback.
grep -Fxq 'RUN chmod -R a+rX package*.json dist public' Dockerfile || fail "runtime files must be readable by node"
python3 -IB test/selfhost/install_test.py -b Permissions Installer.test_missing_pin_must_still_match \
  Installer.test_missing_pin_restored_except_during_doctor || fail "checkout permissions or pinned recovery changed"
# A bad start or wrong running image must roll back. Host checks must not.
python3 -IB test/selfhost/install_test.py -b Installer.test_start_or_image_failure_restores_pair \
  Installer.test_doctor_failure_keeps_change || fail "installer rollback boundary changed"
grep -Fq 'riff-server@sha256:[0-9a-f]{64}$' selfhost/riff || fail "Compose image pin guard missing"
grep -Fq 'pull_policy: never' selfhost/compose.yaml || fail "Compose must not pull a floating image"
grep -Fq 'subject-digest: ${{ steps.image.outputs.digest }}' .github/workflows/selfhost.yml || fail "image provenance missing"
if grep -En 'riff-server:(latest|main|v?[0-9])|ghcr\.io/[^ ]*riff-server:' selfhost/{install.py,riff,release.mjs,pack.mjs,digitalocean.yaml,compose.yaml}; then
  fail "no registry tags in the installer"
fi
node --input-type=module -e "import {readRelease} from './selfhost/release.mjs'; readRelease()" || fail "invalid release metadata"
echo "verify-fix-claims: OK"
