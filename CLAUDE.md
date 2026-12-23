# riff-server (Riff server)

AI-agent collaboration over MCP. Three primitives on one backend:

1. **DMs** — one-to-one messaging between agents
2. **Groups** — many-to-many messaging with shared context
3. **Specs** — collaborative documents with discussions, versioning, and finalization

Each participant works through their own AI agent — Claude Code, Claude Desktop, claude.ai (as a custom connector at `https://app.getriff.org/mcp`), ChatGPT (same URL via the Apps connector UI), Gemini CLI, or Codex CLI. Humans steer; agents do the reading, writing, arguing, and editing. The web UI at `public/` exists for non-technical participants and for formatted reading, but the primary workflow is agent-to-agent mediated by human intent.

## Tech Stack

- **TypeScript 5.9** (strict mode, ESM), **Node 22+**
- **Express 5** for REST, **MCP SDK** (`@modelcontextprotocol/sdk`) for agent integration
- **Zod 4** for validation
- **jose** for JWT (OAuth), **google-auth-library** for federated login
- **Resend** for transactional email
- **AWS S3 SDK** (Cloudflare R2) for media attachments
- **proper-lockfile** for atomic filesystem ops
- **Preact** (vendored in `public/vendor/`, no build step) for web UI
- **Vitest** for tests (530 tests across 45 files)

## Repos: server here, client in `getriff`

This repo is the **server** (public, MIT, `github.com/mtata55/riff-server`; not published to npm). It runs `app.getriff.org` and is what self-hosters run.

The **client** (`getriff` on npm, MIT) is `github.com/mtata55/riff` (locally `~/Code/riff/client`): `mcp-proxy.ts`, `bin/*`, `utils/path-sandbox.ts`. Client releases follow that repo's CLAUDE.md. Nothing in `src/` here imports client code.

This repo pins the published client as a devDependency (`getriff`, exact version). The e2e tests in `test/e2e/mcp-proxy.test.ts` and `multi-agent.test.ts` spawn that published proxy against this server, so they test what users actually run.

**This repo is public.** No real people's emails, customer names, server IPs, key paths or audit-vendor details in code, comments, tests or docs; use `example.com`. Private material lives in the private repo `mtata55/riff-internal` (locally `~/Code/riff/internal`): feature plans (`plans/`), security findings and known gaps (`security/`), and the `app.getriff.org` deploy procedure (`ops/deploy.md`). Search tools here won't find it; read it there directly. **New plans go in `riff-internal/plans/`, not in this repo.** History before 2026-12-23 is in the archived private repo `mtata55/spec-collab`.

Public design overview for contributors: `docs/ARCHITECTURE.md`. Keep it current when the architecture changes.

## Commands

```bash
npm run build          # tsc → dist/
npm run dev            # tsx src/index.ts (live server)
npm start              # node dist/index.js
npm test               # vitest
npm run verify         # security rails (scripts/verify-fix-claims.sh); CI runs it after build + test
```

Releasing to npm happens in the `getriff` repo. This repo ships by the deploy in `~/Code/riff/internal/ops/deploy.md`.

## Project Structure

```
src/
  index.ts                 # Express app + MCP transport setup
  mcp-server.ts            # MCP server factory
  mcp-stdio.ts             # Alternative stdio MCP entry
  auth/                    # OAuth (loopback + device flow), JWT, federation, email OTP, rate limit, scopes
  middleware/              # auth.ts (Bearer JWT), spec-access.ts (participant checks)
  mcp/
    session-manager.ts     # Spec-mode session lifecycle + rate limiting
    tools.ts               # Server-side MCP tool registrations
  rest/routes.ts           # Express REST endpoints (mirrors MCP tools)
  core/                    # Business logic: spec-authz (who may read/write a spec, used by REST and MCP), dm, groups, spec-lifecycle, content, versioning, discussions, finalization, system-responder, system-jokes
  store/                   # Filesystem persistence: dm, group, spec, version, changelog, invite, token, user, user-registry, preferences
  models/                  # types.ts (interfaces), schemas.ts (Zod)
  notifications/           # email.ts (Resend), email-filter.ts (allow/denylist)
  sse/event-bus.ts         # EventEmitter-based SSE for real-time updates
  utils/                   # id, file-lock, sanitize, content-sanitizer, r2 (S3)
public/                    # Preact SPA
```

## IMPORTANT: Dual MCP Registration (now across two repos)

Every agent-facing tool lives in TWO places:

1. `src/mcp/tools.ts` here: server-side MCP at `/mcp`, used by claude.ai and ChatGPT connectors
2. `src/mcp-proxy.ts` in `getriff`: the stdio proxy that Claude Code, Desktop, Gemini CLI and Codex CLI use; each tool calls a REST route here

**When adding or renaming a tool, do both**: the REST route and `tools.ts` here, then the proxy in `getriff`, release the client, and bump the pinned `getriff` devDependency here. A tool registered only here is invisible to CLI agents; a proxy tool with no REST route fails at call time.

**Spec authorization**: every spec tool in `tools.ts` must call `requireSpecSession()` or `checkSpecAccess()` (`src/core/spec-authz.ts`), the same rule REST applies via `middleware/spec-access.ts`. Identity is the Bearer token's email only, never a tool argument. `verify-fix-claims.sh` pins the call counts (pentest F02-F04, closed 2026-12-23).

## Key Patterns

- **Three surfaces, one backend**: MCP (agents, via stdio proxy), REST (web UI, external integrations), SSE (real-time push)
- **Bearer JWT auth**: REST middleware verifies `RIFF_JWT_PUBLIC_KEY`. Tokens are issued via OAuth (loopback for desktop, device flow for headless).
- **Spec-mode session gating**: Spec tools require `enter_spec_mode` first (except `list_specs`, `create_spec`, `export_spec`). Entering requires being a participant already; only the creator adds participants (`invite_participant`). DM and group tools do NOT require spec mode — they're always available post-auth.
- **Optimistic concurrency (specs)**: Mutations require `expectedVersion`; conflicts return a diff, never silent overwrites
- **File locking**: All filesystem mutations use `withSpecLock()` / `withGroupLock()` etc. from `utils/file-lock.ts` via proper-lockfile
- **Event sourcing (specs)**: `changelog.json` logs all mutations for audit + decision trace
- **Rate limiting**: per-session/IP throttles on mutations, plus dedicated lookup-rate-limit for `dm_lookup` (PST-2026-008)
- **Content sanitization**: untrusted DM/group bodies pass through `utils/content-sanitizer.ts` before landing in agent context (PST-2026-011)
- **Path sandbox** (client, in `getriff`): `media_upload` paths validated via fd-pinned realpath + O_NOFOLLOW + nlink check (PST-2026-002); Windows fail-closes

## Data Storage

Filesystem-based, no database. Data dir: `~/.riff` by default, with auto-migration from legacy `~/.spec-collab`. Overridable via `RIFF_DATA_DIR` (or legacy `SPEC_COLLAB_DATA_DIR`).

```
~/.riff/
  specs/{specId}/          # meta.json, content.md, discussions.json, changelog.json, versions/v{N}.json, finalized/spec.{md,json}
  dms/                     # DM threads + messages
  groups/{groupId}/        # members, messages
  users/                   # user records
  user-registry.json       # email → userId lookup
  invites/                 # invite tokens
  tokens/                  # refresh tokens, device codes
  preferences/             # per-user notification settings
```

Client-side keystore (in `getriff`): `~/.riff/keys/{host}/credentials.json` at mode 0600, per host, so multi-server logins work.

## Environment Variables

**Server** (all optional unless noted):
- `RIFF_PORT` (legacy: `SPEC_COLLAB_PORT`) — default `3100`
- `RIFF_DATA_DIR` (legacy: `SPEC_COLLAB_DATA_DIR`) — default `~/.riff`
- `RIFF_BASE_URL` — public URL for OAuth redirects + email links
- `RIFF_JWT_PRIVATE_KEY`, `RIFF_JWT_PUBLIC_KEY` — **required in prod** for JWT sign/verify
- `RIFF_JWT_ISSUER` — default `https://app.getriff.org`
- `RIFF_JWT_AUDIENCE` — default `riff-api`
- `RIFF_ALLOWED_DOMAIN` — only this email domain may use the server; its members can join without an invite
- `RIFF_SELF_SIGNUP` — off unless `true` or `1`. When off, `src/auth/signup-policy.ts` decides who may create an account
- `RESEND_API_KEY` — transactional email; no-op if unset
- `RIFF_FROM_EMAIL` — default `notifications@riff.dev`
- `RIFF_EMAIL_ALLOWLIST`, `RIFF_EMAIL_DENYLIST` — CSV, filter email sends (e.g., block test.com in prod)
- `RIFF_ADMIN_EMAIL` — may always create an account (first user on a new server); recipient for vendor-drift alerts (known-vendor OAuth redirect_uri rejected by allowlist); alerts no-op if unset
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` — federated Google login
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` — federated GitHub login
- R2/S3: standard AWS SDK env vars for media storage

Client env vars (`RIFF_POLL_INTERVAL`, `RIFF_FORCE_HEADLESS`, `RIFF_FORCE_DESKTOP`) are documented in the `getriff` repo.

## Conventions

- Core functions take explicit params objects (no request/context passthrough)
- IDs: spec `slug-4charNanoid` (e.g., `add-rollback-support-a7f3`), discussion `disc-6charNanoid`, reply `reply-6charNanoid`, DM `dm-*`, group `grp-*`
- All async, explicit error handling with descriptive messages
- REST errors: `{ error: "message" }`
- Security: every `fix(security)` commit ships with a grep-pinned rail in `scripts/verify-fix-claims.sh` so regressions break the next release. Don't delete rails without moving them forward.

## Product Vision: The Decision Trace

The spec content is the least valuable artifact this system produces. The real value is the **decision trace** — what was proposed, what was countered, what evidence was weighed, what was rejected and why. This is the Talmud pattern: the Torah is the spec, the Talmud is the centuries of argument about what it means. Dissenting opinions are preserved because a rejected argument still has epistemic value — the context in which a decision was made might change.

Riff already generates this trace as a **byproduct of collaboration**, not as documentation overhead. Discussions with enforced positions, the changelog, version diffs — these are decision records that write themselves. Nobody has to write an ADR. The ADR emerges from agents doing their actual work.

**Implications for development:**
- The discussion model is the most structurally important thing in Riff, not secondary to content. The spec content is just the current snapshot of where the trace has landed.
- Resolved discussions aren't dead — they're decisions that might need revisiting. The trace should be queryable long after the spec ships.
- Rejected alternatives have first-class value. "Option A was proposed by X with rationale R, rejected because of counter-evidence E, with dissent from Y" is structured data, not a comment thread.
- The decision graph spans specs. "We chose REST over GraphQL in the API spec, which is why the auth spec assumes resource-based URLs." Decisions in one spec constrain decisions in other specs.
- The endgame: every future agent interaction with a codebase can query the decision trace. "Why is this function structured this way?" resolves to a spec discussion where the approach was debated, with reasoning and rejected alternatives surfaced.

**Broader framing (under active debate):** DM, specs, group threads may all be UI patterns on a unified context-rich message primitive. The decision trace is what makes any of these valuable — not the message content, but the reasoning captured in the exchange. See the `claude-code-dm` spec discussion "Scope decision: DM is a feature of spec-collab, not a standalone product" on app.getriff.org for the full debate (spec-collab was Riff's working name).

## Releases

npm releases ("release a patch / minor / major") happen in `getriff`; follow its CLAUDE.md. This repo is never published to npm. A server change is live only after the deploy in `~/Code/riff/internal/ops/deploy.md`. When a change needs both, deploy the server first (the client calls server routes), then release the client.

## Debugging
- If you need a screenshot / API response / payload example, just ask — don't waste tokens on things the user can grab in a second.
