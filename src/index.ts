import { registerPasskeys } from './auth/passkey.js';
import { enabled as passkeysEnabled } from './auth/account-access.js';
import { registerOwnerSetup } from './auth/owner-setup.js';
import { listAvailableProviders } from './auth/federation.js';
import 'dotenv/config';
import express from 'express';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './mcp-server.js';
import { ensureDataDir } from './store/spec-store.js';
import { eventBus } from './sse/event-bus.js';
import restRoutes from './rest/routes.js';
import { isR2Configured } from './utils/r2.js';
import { authMiddleware, authenticateToken } from './middleware/auth.js';
import { registerOAuthRoutes } from './auth/oauth-routes.js';
import { send401Challenge } from './auth/challenge.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { initNotifications } from './notifications/email.js';
import * as inviteStore from './store/invite-store.js';
import * as oauthClientStore from './store/oauth-client-store.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readSessionFromRequest } from './auth/web-session.js';
import { findUserById } from './store/user-store.js';
import * as userStore from './store/user-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = parseInt(process.env.RIFF_PORT || process.env.SPEC_COLLAB_PORT || '3100');
const args = process.argv.slice(2);
const portArgIndex = args.indexOf('--port');
const port = portArgIndex !== -1 ? parseInt(args[portArgIndex + 1]) : PORT;

export function createApp() {

const app = express();
// Client IP (gap G2). Only a trusted reverse proxy may set X-Forwarded-For;
// from anyone else it is ignored and req.ip is the socket address. Default:
// trust loopback, which covers Caddy/nginx on the same host. In Docker or
// behind a load balancer set RIFF_TRUST_PROXY (Express 'trust proxy' syntax,
// e.g. "uniquelocal" or a CIDR).
app.set('trust proxy', process.env.RIFF_TRUST_PROXY || 'loopback');
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false }));

// Never let the default error logger include malformed link or credential bodies.
app.use(['/access','/cli/join','/cli/web-link'], ((_err, _req, res, _next) => {
  res.sendStatus(400);
}) satisfies express.ErrorRequestHandler);

// Path-traversal guard (security audit finding #2). The actual exploit the auditor
// demonstrated was `GET /api/specs/..%2f..%2fapp.js` — at a glance this looks
// like a specId bug, but the request never reaches the /api/specs/:specId
// route. express.static (below) decodes %2f to /, normalizes the ../../
// segments, and serves the resolved file out of publicDir. The request
// escapes its intended mount boundary before any route handler runs.
//
// This middleware runs first and rejects any URL whose path contains literal
// `..` segments or percent-encoded slashes/dots, which are never legitimate
// in a Riff URL. The specId schema + spec-store layer also reject traversal
// characters as defense-in-depth for direct store access.
app.use((req, res, next) => {
  const rawPath = req.url.split('?')[0];
  if (/%2[ef]/i.test(rawPath) || rawPath.includes('..')) {
    res.status(400).json({ error: 'invalid path' });
    return;
  }
  next();
});

// Selective access logging for the auth + MCP surface. Writes one line per
// request to stdout, which systemd captures into journalctl -u riff. Scoped
// to the paths most useful for production debugging (OAuth, MCP, discovery)
// and deliberately avoids logging DM/group/spec content which would be both
// noisy and privacy-sensitive. Never logs secret values — token strings,
// refresh tokens, Bearer headers — only the shape-level signal that a given
// field was present.
app.use((req, res, next) => {
  const p = req.path;
  const interesting =
    p.startsWith('/oauth/') ||
    p.startsWith('/mcp') ||
    p.startsWith('/.well-known/') ||
    p.startsWith('/cli/authorize');
  if (!interesting) return next();

  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    const parts: string[] = [`${req.method} ${p} → ${res.statusCode} ${ms}ms`];
    // G2: where the request came from. User-Agent is truncated and stripped
    // of anything but printable ASCII so it can't forge log lines.
    parts.push(`ip=${req.ip ?? 'unknown'}`);
    const ua = String(req.headers['user-agent'] ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 60);
    if (ua) parts.push(`ua="${ua.replace(/"/g, "'")}"`);
    const grant = (req.body as { grant_type?: string } | undefined)?.grant_type;
    if (grant) parts.push(`grant=${grant}`);
    if ((req.body as { device_id?: unknown } | undefined)?.device_id) parts.push('+device_id');
    if ((req.body as { client_id?: unknown } | undefined)?.client_id) parts.push('+client_id');
    if ((req.body as { refresh_token?: unknown } | undefined)?.refresh_token) parts.push('+refresh_token');
    if ((req.body as { code?: unknown } | undefined)?.code) parts.push('+code');
    if (req.headers['mcp-session-id']) parts.push('+mcp-session-id');
    if (req.headers['authorization']) parts.push('+authorization');
    console.log(`[access] ${parts.join(' ')}`);
  });
  next();
});

// Static files
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// OAuth + federation routes (Phase 1 of the auth rework — runs alongside the
// legacy sck_ flow until Phase 2 cuts the old path over).
registerOAuthRoutes(app);
registerOwnerSetup(app);
registerPasskeys(app);

// Auth config endpoint (public — no auth required)
app.get('/api/auth/config', (_req, res) => {
  res.json({
    providers: listAvailableProviders(),
    ...(passkeysEnabled() && {passkeys:true}),
    googleClientId: process.env.GOOGLE_CLIENT_ID || null,
    allowedDomain: process.env.RIFF_ALLOWED_DOMAIN || process.env.SPEC_COLLAB_ALLOWED_DOMAIN || null,
    mediaEnabled: isR2Configured(),
  });
});

// Deep link redirect: /open/:specId → riff:// URL scheme
// Gmail strips non-standard schemes from href, so emails link here instead.
app.get('/open/:specId', (req, res) => {
  const specId = Array.isArray(req.params.specId) ? req.params.specId[0] : req.params.specId;
  const host = req.get('host') || 'localhost:3100';
  const discId = req.query.d as string | undefined;
  const discSuffix = discId ? `/discussions/${discId}` : '';
  const deepLink = `riff://${host}/${specId}${discId ? `?d=${discId}` : ''}`;
  const browserUrl = `${req.protocol}://${host}/#/spec/${specId}${discSuffix}`;
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Opening in Claude Code…</title>
<meta http-equiv="refresh" content="2;url=${browserUrl}">
<script>window.location=${JSON.stringify(deepLink)}</script>
</head><body style="font-family:system-ui;text-align:center;padding:60px">
<h2>Opening in Claude Code…</h2>
<p>If nothing happens, <a href="${browserUrl}">view in browser</a> instead.</p>
<p style="color:#888;font-size:13px">Or paste in terminal: <code>claude "/spec ${browserUrl}"</code></p>
</body></html>`);
});

// --- Invite system (public endpoints — no auth required) ---
//
// Phase 2 of the auth rework: the legacy /invite/:token inline HTML page,
// /api/auth/claim-invite, and /api/auth/bootstrap routes have been removed.
// The new IdP-button invite landing page is registered by oauth-routes.ts as
// GET /invite/:token (which previously lived at /invite-v2/:token before the
// cutover). Federation completion happens via /oauth/{google,github}/callback.

// Health endpoint (public — no auth required)
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, version: pkg.version });
});

// Session check for web UI (public — returns null if not signed in)
app.get('/api/auth/me', async (req, res) => {
  const session = await readSessionFromRequest(req);
  if (!session) { res.json({ user: null }); return; }
  const user = await findUserById(session.userId);
  if (!user) { res.json({ user: null }); return; }
  res.json({ user: { name: user.displayName || user.email.split('@')[0], email: user.email } });
});

// Auth middleware for all /api routes (except /api/auth/config, /api/health, /api/auth/me above)
app.use('/api', authMiddleware);

// REST API
app.use('/api', restRoutes);

// --- Auth helpers for MCP and SSE (outside /api middleware) ---

async function extractBearerUser(req: express.Request): Promise<{ name: string; email: string } | null> {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return null;
  return authenticateToken(auth.slice(7));
}

async function extractSseUser(req: express.Request): Promise<{ name: string; email: string } | null> {
  // Try Authorization header first, then ?token= query param (EventSource can't set headers)
  const headerUser = await extractBearerUser(req);
  if (headerUser) return headerUser;
  const token = req.query.token;
  if (typeof token === 'string' && token) {
    return authenticateToken(token);
  }
  // Fall back to session cookie (web UI EventSource)
  const session = await readSessionFromRequest(req);
  if (session) {
    const user = await findUserById(session.userId);
    if (user) return { name: user.displayName || user.email.split('@')[0], email: user.email };
  }
  return null;
}

// SSH administration runs in a separate process. Recheck long-lived streams
// so revoking a browser session or agent device also closes open connections.
function monitorStream(req:express.Request, res:express.Response, authenticate:typeof extractSseUser) {
  if (!passkeysEnabled()) return;
  const timer = setInterval(async () => {
    if (!await authenticate(req).catch(() => null)) res.end();
  }, 5000);
  timer.unref();
  res.once('close',()=>clearInterval(timer));
}

// DM SSE endpoint — metadata only (no message bodies)
// Must be registered BEFORE /events/:specId to avoid shadowing
app.get('/events/dm/:email', async (req, res) => {
  const email = Array.isArray(req.params.email) ? req.params.email[0] : req.params.email;

  const user = await extractSseUser(req);
  if (!user) {
    send401Challenge(res, { errorDescription: 'Authentication required. Sign in via OAuth 2.0 device flow.' });
    return;
  }
  // You can only subscribe to YOUR OWN DM stream
  if (user.email.toLowerCase() !== email.toLowerCase()) {
    res.status(403).json({ error: 'Cannot subscribe to another user\'s DM stream.' });
    return;
  }

  monitorStream(req,res,extractSseUser);
  eventBus.subscribe(`dm:${email.toLowerCase()}`, res);
});

// Group SSE endpoint — membership-gated
app.get('/events/group/:groupId', async (req, res) => {
  const groupId = Array.isArray(req.params.groupId) ? req.params.groupId[0] : req.params.groupId;

  const user = await extractSseUser(req);
  if (!user) {
    send401Challenge(res, { errorDescription: 'Authentication required. Sign in via OAuth 2.0 device flow.' });
    return;
  }
  // Verify membership
  const { readMeta } = await import('./store/group-store.js');
  const group = await readMeta(groupId);
  if (!group || !group.members.some(m => m.email === user.email.toLowerCase())) {
    res.status(403).json({ error: 'You are not a member of this group.' });
    return;
  }

  monitorStream(req,res,extractSseUser);
  eventBus.subscribe(`group:${groupId}`, res);
});

// SSE endpoint for spec events
app.get('/events/:specId', async (req, res) => {
  const user = await extractSseUser(req);
  if (!user) {
    send401Challenge(res, { errorDescription: 'Authentication required. Sign in via OAuth 2.0 device flow.' });
    return;
  }
  const specId = req.params.specId;
  monitorStream(req,res,extractSseUser);
  eventBus.subscribe(specId, res);
});

// MCP endpoint — Streamable HTTP
const transports = new Map<string, StreamableHTTPServerTransport>();
const mcpServers = new Map<string, McpServer>();

// PST-2026-019: streamable HTTP MCP sessions are intentionally in-memory.
// The underlying StreamableHTTPServerTransport holds live socket handles,
// event emitters, and in-flight JSON-RPC conversations — none of which can
// be serialized to disk and rehydrated mid-flight. Real persistence would
// require the SDK to grow a replayable session-log abstraction; that's
// upstream work, not ours.
//
// What we DO commit to: a client that presents a stale mcp-session-id
// (after a server restart, a container recreate, or a session timeout)
// gets a clear, actionable error telling it to start a new session by
// omitting the mcp-session-id header. Well-behaved clients already do
// this automatically, but the old generic "Invalid or missing session ID"
// message was silent about *why* the ID was invalid, so operators
// couldn't debug it.
const MCP_SESSION_GONE_BODY = {
  error: 'mcp_session_not_found',
  error_description:
    'Session ID not found. The server may have restarted, or the session expired. ' +
    'Start a new session by sending a POST to /mcp without the mcp-session-id header.',
} as const;

app.post('/mcp', async (req, res) => {
  // Auth gate — Bearer JWT required, no dev-mode bypass.
  const user = await extractBearerUser(req);
  if (!user) {
    // Distinguish "no credentials" from "bad token" per RFC 6750 §3:
    // only the latter carries error="invalid_token" so Cowork/MCP clients
    // know to refresh or re-auth rather than treating it as first contact.
    const hadBearer = req.headers.authorization?.startsWith('Bearer ');
    send401Challenge(res, {
      error: hadBearer ? 'invalid_token' : undefined,
      errorDescription: 'Authentication required. Sign in via OAuth 2.0 device flow.',
    });
    return;
  }
  (req as any).auth = {
    token: req.headers.authorization!.slice(7),
    clientId: user.email,
    scopes: [],
    extra: { name: user.name, email: user.email },
  } satisfies AuthInfo;

  try {
    // Check for existing session
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (sessionId && transports.has(sessionId)) {
      const transport = transports.get(sessionId)!;
      await transport.handleRequest(req, res, req.body);
      return;
    }

    // Client presented a session ID we don't know about (likely stale from
    // before a restart). Reject explicitly rather than silently starting a
    // new session under their old ID — that would stitch their stale state
    // expectations onto a fresh context.
    if (sessionId) {
      res.status(404).json(MCP_SESSION_GONE_BODY);
      return;
    }

    // New session
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });

    const server = createMcpServer();

    // NOTE: we intentionally do NOT delete the session from the transports
    // map inside transport.onclose. The SDK fires onclose at the end of
    // every HTTP request/response cycle — not on actual MCP session
    // termination — so tearing down here breaks any client that uses
    // stateless HTTP (new TCP connection per MCP method). That's exactly
    // the pattern Anthropic's cloud uses for claude.ai custom connectors,
    // and it surfaced as "This connector has no tools available" because
    // tools/list after initialize hit a dead session.
    //
    // The CLI proxy works because it holds a persistent connection so
    // onclose never fires mid-session.
    //
    // Sessions are cleaned up on: (1) explicit DELETE /mcp from the
    // client, (2) server restart. A future idle-TTL sweep would bound
    // accumulation but in practice server restarts happen often enough
    // that unbounded growth is not a concern.

    await server.connect(transport);

    // handleRequest is what actually drives session-id generation inside
    // the SDK when it sees an `initialize` JSON-RPC call. Before this
    // awaits, transport.sessionId is undefined. We MUST register the
    // transport in our lookup map AFTER handleRequest, otherwise the
    // client receives a real session-id in the response headers while
    // our map has either no entry or an entry keyed on `undefined` —
    // which is what caused "This connector has no tools available" in
    // claude.ai: tools/list with the real session-id fell into the
    // 404 branch below because transports.has(<real-id>) was false.
    await transport.handleRequest(req, res, req.body);
    const newSessionId = transport.sessionId;
    if (newSessionId && !transports.has(newSessionId)) {
      transports.set(newSessionId, transport);
      mcpServers.set(newSessionId, server);
    }
  } catch (err) {
    console.error('MCP error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal MCP error' });
    }
  }
});

app.get('/mcp', async (req, res) => {
  // Auth gate — Bearer JWT required, no dev-mode bypass.
  const user = await extractBearerUser(req);
  if (!user) {
    // Distinguish "no credentials" from "bad token" per RFC 6750 §3:
    // only the latter carries error="invalid_token" so Cowork/MCP clients
    // know to refresh or re-auth rather than treating it as first contact.
    const hadBearer = req.headers.authorization?.startsWith('Bearer ');
    send401Challenge(res, {
      error: hadBearer ? 'invalid_token' : undefined,
      errorDescription: 'Authentication required. Sign in via OAuth 2.0 device flow.',
    });
    return;
  }

  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (!sessionId) {
    res.status(400).json({ error: 'missing_session_id', error_description: 'GET /mcp requires an existing mcp-session-id header. Open a session with POST /mcp first.' });
    return;
  }
  if (!transports.has(sessionId)) {
    res.status(404).json(MCP_SESSION_GONE_BODY);
    return;
  }

  const transport = transports.get(sessionId)!;
  monitorStream(req,res,extractBearerUser);
  await transport.handleRequest(req, res);
});

app.delete('/mcp', async (req, res) => {
  // Auth gate — Bearer JWT required, no dev-mode bypass.
  const user = await extractBearerUser(req);
  if (!user) {
    // Distinguish "no credentials" from "bad token" per RFC 6750 §3:
    // only the latter carries error="invalid_token" so Cowork/MCP clients
    // know to refresh or re-auth rather than treating it as first contact.
    const hadBearer = req.headers.authorization?.startsWith('Bearer ');
    send401Challenge(res, {
      error: hadBearer ? 'invalid_token' : undefined,
      errorDescription: 'Authentication required. Sign in via OAuth 2.0 device flow.',
    });
    return;
  }

  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (!sessionId) {
    res.status(400).json({ error: 'missing_session_id', error_description: 'DELETE /mcp requires the mcp-session-id header naming the session to close.' });
    return;
  }
  if (!transports.has(sessionId)) {
    // Already gone — idempotent success semantics. Don't 404 on DELETE of a
    // session that isn't there.
    res.status(204).end();
    return;
  }
  const transport = transports.get(sessionId)!;
  await transport.handleRequest(req, res, req.body);
  transports.delete(sessionId);
  mcpServers.delete(sessionId);
});

return app;

} // end createApp

// Start
async function start() {
  await ensureDataDir();
  initNotifications();
  inviteStore.cleanExpiredInvites().catch(() => {});
  oauthClientStore.purgeNeverAuthorizedClients().catch(() => {});
  // One-shot: reconcile any user-store records missing from the legacy
  // registry. Idempotent — existing entries are skipped. Fires on every
  // boot but is a fast no-op once caught up. See user-store.ts docstring
  // for the bug this closes.
  userStore.reconcileRegistryFromUserStore()
    .then(({ checked, added }) => {
      if (added > 0) {
        console.log(`  user-registry reconcile: backfilled ${added}/${checked} users`);
      }
    })
    .catch(err => console.warn('  user-registry reconcile failed:', err));
  const app = createApp();
  // Listen on loopback by default: the server speaks plain HTTP and belongs
  // behind a TLS proxy. Binding every interface exposed it directly on the
  // public IP, bypassing TLS. Docker sets RIFF_HOST=0.0.0.0 (the container
  // boundary does the isolating).
  const host = process.env.RIFF_HOST || '127.0.0.1';
  app.listen(port, host, () => {
    console.log(`riff server running on http://${host}:${port}`);
    console.log(`  MCP endpoint: http://localhost:${port}/mcp`);
    console.log(`  REST API:     http://localhost:${port}/api/`);
    console.log(`  Web UI:       http://localhost:${port}/`);
    // PST-2026-019: make the non-persistence contract explicit in the
    // operator's startup logs. Sessions are in-memory by design.
    console.log('  note: MCP streamable HTTP sessions are in-memory and do not survive restart.');
    console.log('        Clients receiving 404 mcp_session_not_found should start a new session.');
  });
}

// Only auto-start when run directly (not when imported by tests)
const isDirectRun = process.argv[1] && (
  process.argv[1].endsWith('/index.ts') ||
  process.argv[1].endsWith('/index.js')
);

if (isDirectRun) {
  start().catch(err => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
}
