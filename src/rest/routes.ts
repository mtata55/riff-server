import { Router, type Request, type Response } from 'express';
import * as specLifecycle from '../core/spec-lifecycle.js';
import * as content from '../core/content.js';
import * as versioning from '../core/versioning.js';
import * as discussionsCore from '../core/discussions.js';
import * as finalization from '../core/finalization.js';
import * as changelogStore from '../store/changelog-store.js';
import * as specStore from '../store/spec-store.js';
import * as dm from '../core/dm.js';
import * as userRegistry from '../store/user-registry.js';
import * as inviteStore from '../store/invite-store.js';
import {
  createSpecSchema,
  dmSendSchema,
  dmReplySchema,
  uploadSpecSchema,
  uploadUrlSchema,
  joinSpecSchema,
  inviteParticipantSchema,
  inviteParticipantsSchema,
  updateSpecSchema,
  openDiscussionSchema,
  replySchema,
  resolveDiscussionSchema,
  rollbackSchema,
  finalizeSchema,
  exportSpecSchema,
} from '../models/schemas.js';
import * as r2 from '../utils/r2.js';
import * as preferencesStore from '../store/preferences-store.js';
import { nanoid } from 'nanoid';
import { requireSpecAccess, requireSpecCreator } from '../middleware/spec-access.js';
import { alertSpecAction } from '../notifications/security.js';
import { requireScope, SCOPES } from '../auth/scopes.js';
import { listUserDevices, findDevice, revokeDevice } from '../store/token-store.js';

const router = Router();

// Spec access control (security audit finding #3). Runs on every
// /specs/:specId scoped route. Private by default: non-participants get 403.
// Demo specs allow reads from anyone, writes capped at 5 per user.
router.use('/specs/:specId', requireSpecAccess);

// Auto-persist email for authenticated users on any spec-scoped request.
// Fire-and-forget — never blocks the response. Runs AFTER access control
// so only legitimate participants trigger the write.
router.use('/specs/:specId', (req: Request, _res: Response, next) => {
  const email = req.user?.email;
  const name = req.user?.name;
  const specId = p(req, 'specId');
  if (email && name && specId) {
    // Only write if the spec actually exists (has meta.json)
    specStore.specExists(specId).then(exists => {
      if (!exists) return;
      return specStore.readEmails(specId).then(emails => {
        if (emails[name] !== email) {
          emails[name] = email;
          specStore.writeEmails(specId, emails).catch(() => {});
        }
      });
    }).catch(() => {});
  }
  next();
});

function p(req: Request, name: string): string {
  const v = req.params[name];
  return Array.isArray(v) ? v[0] : v;
}

function q(req: Request, name: string): string | undefined {
  const v = req.query[name];
  if (v === undefined) return undefined;
  if (Array.isArray(v)) return String(v[0]);
  if (typeof v === 'object') return undefined;
  return String(v);
}

/**
 * PST-2026-018 (closed in v1.0.3 follow-up, round 3): the dev-mode body-param
 * fallback is gone. Identity is derived solely from `req.user`, which the
 * auth middleware populates from the verified Bearer JWT. Routes that need
 * caller identity will get an empty string / undefined here when there is no
 * authenticated user, and either reject with 400/401 or fail closed when
 * passed downstream. There is no way to drive identity from a request body.
 */
function getParticipantName(req: Request): string {
  return req.user?.name ?? '';
}

function getEmail(req: Request): string | undefined {
  return req.user?.email;
}

/**
 * Strip server filesystem paths from error messages before sending to clients.
 * Prevents security audit finding #14 — errors like "ENOENT: /var/lib/riff/specs/
 * foo/meta.json" disclose the server's directory structure.
 */
function safeError(err: unknown): string {
  const msg = (err as Error).message || 'Unknown error';
  const dataDir = specStore.getDataDir();
  const escaped = dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return msg.replace(new RegExp(escaped + '[^\\s"\']*', 'g'), '<server-path>');
}

// Simple rate limiter for REST clients
const rateLimits = new Map<string, number[]>();
const RATE_LIMIT_WINDOW = 60_000;
const RATE_LIMIT_MAX = 10;

function checkRestRateLimit(key: string): { allowed: boolean; retryAfter?: number } {
  const now = Date.now();
  const timestamps = (rateLimits.get(key) || []).filter(t => now - t < RATE_LIMIT_WINDOW);
  rateLimits.set(key, timestamps);

  if (timestamps.length >= RATE_LIMIT_MAX) {
    const oldest = timestamps[0];
    return { allowed: false, retryAfter: Math.ceil((oldest + RATE_LIMIT_WINDOW - now) / 1000) };
  }

  timestamps.push(now);
  return { allowed: true };
}

function getRateLimitKey(req: Request): string {
  const participant = req.user?.email || (req.body as Record<string, unknown>)?.participantName || 'anonymous';
  const ip = req.ip || 'unknown';
  return `${participant}:${ip}`;
}

// === Media ===

router.post('/media/upload-url', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    if (!r2.isR2Configured()) {
      res.status(503).json({ error: 'Media storage is not configured.' });
      return;
    }
    const parsed = uploadUrlSchema.parse(req.body);
    const validationError = r2.validateFile(parsed.filename, parsed.contentType, parsed.size);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }
    const safeFilename = parsed.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `media/${nanoid()}/${safeFilename}`;
    const uploadUrl = await r2.getUploadUrl(key, parsed.contentType);
    res.json({ key, uploadUrl });
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/media/download-url', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    if (!r2.isR2Configured()) {
      res.status(503).json({ error: 'Media storage is not configured.' });
      return;
    }
    const key = q(req, 'key');
    if (!key) {
      res.status(400).json({ error: 'key query parameter is required.' });
      return;
    }
    const url = await r2.getDownloadUrl(key);
    res.json({ url });
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// === Decision Feed ===

router.get('/feed/decisions', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const email = req.user?.email;
    const { specs } = await specLifecycle.listAllSpecs({ email });

    const items: unknown[] = [];

    // Gather discussions from all specs
    for (const spec of specs) {
      try {
        const discussionsData = await specStore.readDiscussions(spec.specId);
        for (const disc of discussionsData.discussions) {
          const latestReply = disc.replies.length > 0
            ? disc.replies[disc.replies.length - 1].createdAt
            : disc.openedAt;
          const latestActivity = disc.resolvedAt || latestReply;

          items.push({
            type: 'discussion',
            specId: spec.specId,
            specTitle: spec.title,
            specStatus: spec.status,
            participantCount: spec.participants.length,
            discussionId: disc.id,
            heading: disc.heading,
            topic: disc.topic,
            status: disc.status,
            openedBy: disc.openedBy,
            openedAt: disc.openedAt,
            resolvedBy: disc.resolvedBy,
            resolvedAt: disc.resolvedAt,
            resolution: disc.resolution,
            replies: disc.replies.map(r => ({
              participantName: r.participantName,
              body: r.body,
              createdAt: r.createdAt,
            })),
            latestActivity,
          });
        }
      } catch {
        // Skip specs with no discussions
      }
    }

    // Gather decision-adjacent DMs (only those linked to a spec)
    if (email) {
      try {
        const inbox = await dm.getInbox({ email, unreadOnly: false, pendingOnly: false, limit: 50 });
        for (const msg of inbox.messages) {
          if (!msg.specId) continue;
          const spec = specs.find(s => s.specId === msg.specId);
          items.push({
            type: 'dm',
            threadId: msg.threadId,
            from: msg.from,
            fromDisplayName: msg.fromDisplayName,
            body: msg.body,
            intent: msg.intent,
            specId: msg.specId,
            specTitle: spec?.title || msg.specId,
            sentAt: msg.sentAt,
            unread: !msg.readAt && !msg.isSender,
            latestActivity: msg.sentAt,
          });
        }
      } catch {
        // DM fetch failed — continue without DMs
      }
    }

    // Sort by latest activity, most recent first
    items.sort((a: any, b: any) =>
      new Date(b.latestActivity).getTime() - new Date(a.latestActivity).getTime()
    );

    res.json({ items });
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

// === Spec Lifecycle ===

router.post('/specs', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const params = createSpecSchema.parse({
      ...body,
      participantName: getParticipantName(req),
      email: getEmail(req),
    });
    const result = await specLifecycle.createSpec(params);
    res.status(201).json(result);
  } catch (err: unknown) {
    const message = safeError(err);
    res.status(400).json({ error: message });
  }
});

router.post('/specs/:specId/upload', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const rateCheck = checkRestRateLimit(getRateLimitKey(req));
    if (!rateCheck.allowed) {
      res.status(429).json({ error: `Rate limit — max 10 edits/minute. Wait ${rateCheck.retryAfter} seconds.` });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const params = uploadSpecSchema.parse({
      specId: p(req, 'specId'),
      ...body,
      participantName: getParticipantName(req),
    });
    const result = await specLifecycle.uploadSpec(params);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// Direct join is blocked by requireSpecAccess — a non-participant can't hit
// this route because the middleware returns 403 first. An existing participant
// hitting it is a no-op (joinSpec finds them and updates lastActiveAt). New
// participants are added via /specs/:specId/invite (creator-only).
router.post('/specs/:specId/join', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const params = joinSpecSchema.parse({
      specId: p(req, 'specId'),
      ...body,
      participantName: getParticipantName(req),
      email: getEmail(req),
    });
    const result = await specLifecycle.joinSpec(params);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// Links guide existing participants through sign-in. Membership remains a
// separate creator decision. Revoking the link does not remove membership.
router.post('/specs/:specId/invite-link', requireScope(SCOPES.SPECS_WRITE), requireSpecCreator, async (req, res) => {
  const specId = p(req, 'specId');
  const email = String(req.body?.email || '').trim().toLowerCase();
  const meta = await specStore.readMeta(specId);
  if (!email || !meta.participants.some(person => person.email?.toLowerCase() === email)) {
    res.status(400).json({error:'Add this participant before creating a link.'}); return;
  }
  if (req.body.revoke === true) {
    await inviteStore.revokeSpecInvite(specId, email);
    res.json({revoked:true}); return;
  }
  let link;
  try {
    link = await specLifecycle.signInLink(meta,email,getParticipantName(req),req.user!.email);
  } catch (err) {
    if (!(err instanceof specLifecycle.RemovedInvitee)) throw err;
    res.status(400).json({error:err.message}); return;
  }
  if (!link.inviteUrl) { res.sendStatus(403); return; }
  const url = new URL(link.inviteUrl);
  res.set('Cache-Control','no-store').json({path:url.pathname + url.hash, expiresAt:link.expiresAt});
});

router.post('/specs/:specId/invite', requireScope(SCOPES.SPECS_WRITE), requireSpecCreator, async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;

    // Support both single invite and batch invite
    if (Array.isArray(body.participants)) {
      const params = inviteParticipantsSchema.parse({
        specId: p(req, 'specId'),
        invitedBy: getParticipantName(req),
        participants: body.participants,
      });
      const result = await specLifecycle.inviteParticipants({...params,actor:req.user!.email});
      res.set('Cache-Control', 'no-store').json(result);
    } else {
      const params = inviteParticipantSchema.parse({
        specId: p(req, 'specId'),
        invitedBy: getParticipantName(req),
        participantName: String(body.participantName || ''),
        email: String(body.email || ''),
      });
      const result = await specLifecycle.inviteParticipant({...params,actor:req.user!.email});
      res.set('Cache-Control', 'no-store').json(result);
    }
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/specs', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const email = req.user?.email;
    const result = await specLifecycle.listAllSpecs({ email });
    res.json(result);
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

router.get('/specs/:specId', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const result = await specLifecycle.getSpec({ specId: p(req, 'specId') });
    res.json(result);
  } catch (err: unknown) {
    res.status(404).json({ error: safeError(err) });
  }
});

// === Content Editing ===

router.put('/specs/:specId/content', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const rateCheck = checkRestRateLimit(getRateLimitKey(req));
    if (!rateCheck.allowed) {
      res.status(429).json({ error: `Rate limit — max 10 edits/minute. Wait ${rateCheck.retryAfter} seconds.` });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const params = updateSpecSchema.parse({
      specId: p(req, 'specId'),
      ...body,
      participantName: getParticipantName(req),
    });
    const result = await content.updateSpec(params);

    if ('conflict' in result) {
      res.status(409).json({
        error: `Conflict — spec is now at v${result.currentVersion}. Re-read and retry.`,
        conflict: true,
        currentVersion: result.currentVersion,
        diff: result.diff,
      });
      return;
    }

    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// === Discussions ===

router.post('/specs/:specId/discussions', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const params = openDiscussionSchema.parse({
      specId: p(req, 'specId'),
      ...body,
      participantName: getParticipantName(req),
    });
    const result = await discussionsCore.openDiscussion(params);
    res.status(201).json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/specs/:specId/discussions/:id/reply', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const params = replySchema.parse({
      specId: p(req, 'specId'),
      discussionId: p(req, 'id'),
      ...body,
      participantName: getParticipantName(req),
    });
    const result = await discussionsCore.reply(params);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/specs/:specId/discussions/:id/resolve', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const params = resolveDiscussionSchema.parse({
      specId: p(req, 'specId'),
      discussionId: p(req, 'id'),
      ...body,
      participantName: getParticipantName(req),
    });
    const result = await discussionsCore.resolveDiscussion(params);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/specs/:specId/discussions/:id', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const result = await discussionsCore.getDiscussion({
      specId: p(req, 'specId'),
      discussionId: p(req, 'id'),
    });
    if (!result) {
      res.status(404).json({ error: 'Discussion not found' });
      return;
    }
    res.json(result);
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

// === Versioning ===

router.get('/specs/:specId/versions', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const limit = parseInt(q(req, 'limit') || '20');
    const offset = parseInt(q(req, 'offset') || '0');
    const result = await versioning.listVersions({
      specId: p(req, 'specId'),
      limit,
      offset,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

router.get('/specs/:specId/versions/:v', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const version = parseInt(p(req, 'v'));
    const result = await versioning.getVersion({
      specId: p(req, 'specId'),
      version,
    });
    if (!result) {
      res.status(404).json({ error: 'Version not found' });
      return;
    }
    res.json(result);
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

router.get('/specs/:specId/versions/:from/diff/:to', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const from = parseInt(p(req, 'from'));
    const to = parseInt(p(req, 'to'));
    const result = await versioning.diffVersions({
      specId: p(req, 'specId'),
      from,
      to,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/specs/:specId/rollback', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const rateCheck = checkRestRateLimit(getRateLimitKey(req));
    if (!rateCheck.allowed) {
      res.status(429).json({ error: `Rate limit — max 10 edits/minute. Wait ${rateCheck.retryAfter} seconds.` });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const params = rollbackSchema.parse({
      specId: p(req, 'specId'),
      ...body,
      participantName: getParticipantName(req),
    });
    const result = await versioning.rollback(params);

    if ('conflict' in result) {
      res.status(409).json({
        error: `Conflict — spec is now at v${result.currentVersion}. Re-read and retry.`,
        conflict: true,
        currentVersion: result.currentVersion,
      });
      return;
    }

    void alertSpecAction(req.user?.email, p(req, 'specId'), 'spec_rolled_back');
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// === Changelog ===

router.get('/specs/:specId/changelog', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const since = q(req, 'since');
    const limit = parseInt(q(req, 'limit') || '20');
    const result = await changelogStore.getChangelog(p(req, 'specId'), since, limit);
    res.json(result);
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

// === Finalization ===

router.post('/specs/:specId/finalize', requireScope(SCOPES.SPECS_WRITE), async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const params = finalizeSchema.parse({
      specId: p(req, 'specId'),
      ...body,
      participantName: getParticipantName(req),
    });
    const result = await finalization.finalize(params);
    void alertSpecAction(req.user?.email, p(req, 'specId'), 'spec_finalized');
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/specs/:specId/export', requireScope(SCOPES.SPECS_READ), async (req: Request, res: Response) => {
  try {
    const params = exportSpecSchema.parse({
      specId: p(req, 'specId'),
      format: q(req, 'format') || 'markdown',
      include: q(req, 'include') || 'content',
    });
    const result = await finalization.exportSpec(params);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// === Notification Preferences ===
//
// Phase 2 of the auth rework removed the legacy /auth/{generate-key,
// revoke-key,keys} endpoints. Device-token revocation is handled by
// POST /oauth/revoke (see src/auth/oauth-routes.ts). A future v2 may add
// a per-user device list endpoint backed by token-store.listUserDevices().

router.get('/preferences', async (req: Request, res: Response) => {
  try {
    const email = req.user?.email;
    if (!email) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const prefs = await preferencesStore.getPreferences(email);
    res.json(prefs);
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

router.put('/preferences', async (req: Request, res: Response) => {
  try {
    const email = req.user?.email;
    if (!email) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const body = req.body as Record<string, unknown>;
    const update: Record<string, boolean> = {};
    for (const key of ['dm', 'group', 'group_mention', 'discussion', 'security']) {
      if (typeof body[key] === 'boolean') {
        update[key] = body[key] as boolean;
      }
    }
    const prefs = await preferencesStore.updatePreferences(email, update);
    res.json(prefs);
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

// === Device Management ===

router.get('/account/devices', async (req: Request, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const devices = await listUserDevices(userId);
    const safe = devices.map(d => ({
      deviceId: d.deviceId,
      label: d.label || 'Unknown device',
      createdAt: d.createdAt,
      lastUsedAt: d.lastUsedAt,
      expiresAt: d.expiresAt,
      revokedAt: d.revokedAt,
      scopes: d.scopes,
      isCurrent: d.deviceId === req.user?.deviceId,
    }));
    res.json({ devices: safe });
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

router.post('/account/devices/:deviceId/revoke', async (req: Request, res: Response) => {
  try {
    const userId = req.user?.userId;
    const deviceId = p(req, 'deviceId');
    if (!userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const device = await findDevice(deviceId);
    if (!device || device.userId !== userId) {
      res.json({ revoked: false });
      return;
    }
    const ok = await revokeDevice(deviceId);
    res.json({ revoked: ok });
  } catch (err: unknown) {
    res.status(500).json({ error: safeError(err) });
  }
});

// === Direct Messaging (Riff) ===

/** Get DM caller identity. Auth-only — no body/query fallback. */
function getDmEmail(req: Request): string {
  if (req.user?.email) return req.user.email.toLowerCase().trim();
  throw new Error('Authentication required.');
}

router.post('/dm/send', requireScope(SCOPES.DM_WRITE), async (req: Request, res: Response) => {
  try {
    const rateCheck = checkRestRateLimit(getRateLimitKey(req));
    if (!rateCheck.allowed) {
      res.status(429).json({ error: `Rate limit — try again in ${rateCheck.retryAfter} seconds.` });
      return;
    }

    const email = getDmEmail(req);
    const body = req.body as Record<string, unknown>;
    const parsed = dmSendSchema.parse(body);
    const result = await dm.sendDm({
      senderEmail: email,
      senderDisplayName: req.user?.name,
      to: parsed.to,
      body: parsed.body,
      intent: parsed.intent,
      context: parsed.context,
      specId: parsed.specId,
      sentVia: parsed.sentVia,
      attachments: parsed.attachments,
      onboardingContext: parsed.onboardingContext,
    });
    res.status(201).json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/dm/triage', requireScope(SCOPES.DM_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const result = await dm.getInboxTriage(email);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/dm/inbox', requireScope(SCOPES.DM_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const unreadOnly = q(req, 'unreadOnly') === 'true';
    const pendingOnly = q(req, 'pendingOnly') === 'true';
    const withEmail = q(req, 'withEmail') || undefined;
    const limit = parseInt(q(req, 'limit') || '20');
    const result = await dm.getInbox({ email, unreadOnly, pendingOnly, withEmail, limit }) as Record<string, unknown>;
    // Include pending invite nudges for the sender
    const nudges = await inviteStore.getInvitesNeedingNudge(email);
    if (nudges.length > 0) {
      result.pendingInviteNudges = nudges.map(inv => ({
        email: inv.email,
        invitedAt: inv.createdAt,
        onboardingContext: inv.onboardingContext || null,
      }));
    }
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/dm/messages/:id', requireScope(SCOPES.DM_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const result = await dm.readMessage({ email, messageId: p(req, 'id') });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/dm/reply', requireScope(SCOPES.DM_WRITE), async (req: Request, res: Response) => {
  try {
    const rateCheck = checkRestRateLimit(getRateLimitKey(req));
    if (!rateCheck.allowed) {
      res.status(429).json({ error: `Rate limit — try again in ${rateCheck.retryAfter} seconds.` });
      return;
    }

    const email = getDmEmail(req);
    const body = req.body as Record<string, unknown>;
    const parsed = dmReplySchema.parse(body);
    const result = await dm.replyToDm({
      senderEmail: email,
      senderDisplayName: req.user?.name,
      messageId: parsed.messageId,
      body: parsed.body,
      intent: parsed.intent,
      context: parsed.context,
      sentVia: parsed.sentVia,
      attachments: parsed.attachments,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.delete('/dm/messages/:id', requireScope(SCOPES.DM_WRITE), async (req: Request, res: Response) => {
  try {
    const rateCheck = checkRestRateLimit(getRateLimitKey(req));
    if (!rateCheck.allowed) {
      res.status(429).json({ error: `Rate limit — try again in ${rateCheck.retryAfter} seconds.` });
      return;
    }

    const email = getDmEmail(req);
    const result = await dm.deleteDm({ email, messageId: p(req, 'id') });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/dm/noted', requireScope(SCOPES.DM_WRITE), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const { threadId } = req.body as { threadId: string };
    if (!threadId) {
      res.status(400).json({ error: 'threadId is required' });
      return;
    }
    const result = await dm.noteDm({ email, threadId });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// security audit finding #7: dm_lookup user enumeration. Hardened:
//   - Min query bumped from 2 to 3 chars (reduces enumeration surface)
//   - Rate limited to 10 lookups/min per IP (prevents mass harvesting)
//   - lastSeen stripped from response (no activity tracking leakage)
const lookupRateLimits = new Map<string, number[]>();
const LOOKUP_RATE_WINDOW = 60_000;
const LOOKUP_RATE_MAX = 10;

router.get('/dm/lookup', requireScope(SCOPES.DM_READ), async (req: Request, res: Response) => {
  try {
    // Rate limit by IP
    const ip = getRateLimitKey(req);
    const now = Date.now();
    const timestamps = lookupRateLimits.get(ip) ?? [];
    const recent = timestamps.filter(t => now - t < LOOKUP_RATE_WINDOW);
    if (recent.length >= LOOKUP_RATE_MAX) {
      res.status(429).json({ error: 'Too many lookups. Try again in a minute.' });
      return;
    }
    recent.push(now);
    lookupRateLimits.set(ip, recent);

    const query = q(req, 'query') || '';
    const limit = Math.min(parseInt(q(req, 'limit') || '5'), 10);
    if (query.length < 3) {
      res.status(400).json({ error: 'Query must be at least 3 characters.' });
      return;
    }
    const results = await userRegistry.lookupUsers(query, limit);
    // Strip lastSeen — no reason to expose activity timestamps to arbitrary callers
    const sanitized = results.map(({ email, displayName }: { email: string; displayName: string; lastSeen?: string }) => ({
      email,
      displayName,
    }));
    res.json({ results: sanitized });
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

// === Group Messaging ===

import * as groups from '../core/groups.js';
import {
  groupCreateSchema,
  groupSendSchema,
  groupInboxSchema,
  groupMembersSchema,
  groupNotedSchema,
} from '../models/schemas.js';

router.post('/groups', requireScope(SCOPES.GROUPS_WRITE), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const parsed = groupCreateSchema.parse(req.body);
    const result = await groups.createGroup({
      senderEmail: email,
      senderDisplayName: req.user?.name,
      name: parsed.name,
      purpose: parsed.purpose,
      members: parsed.members,
    });
    res.status(201).json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/groups', requireScope(SCOPES.GROUPS_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const result = await groups.listGroups(email);
    res.json({ groups: result });
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/groups/:id', requireScope(SCOPES.GROUPS_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const groupId = p(req, 'id');
    const { readMeta } = await import('../store/group-store.js');
    const group = await readMeta(groupId);
    if (!group) {
      res.status(404).json({ error: `Group not found: ${groupId}` });
      return;
    }
    // Membership check: only members can view group metadata
    if (!group.members.some(m => m.email === email.toLowerCase().trim())) {
      res.status(403).json({ error: 'You are not a member of this group.' });
      return;
    }
    res.json(group);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/groups/:id/messages', requireScope(SCOPES.GROUPS_WRITE), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const rateCheck = checkRestRateLimit(`group:${email}`);
    if (!rateCheck.allowed) {
      res.status(429).json({ error: `Rate limit — try again in ${rateCheck.retryAfter} seconds.` });
      return;
    }
    const groupId = p(req, 'id');
    const parsed = groupSendSchema.parse({ ...req.body, groupId });
    const result = await groups.sendGroupMessage({
      senderEmail: email,
      senderDisplayName: req.user?.name,
      groupId,
      body: parsed.body,
      intent: parsed.intent,
      context: parsed.context,
      replyTo: parsed.replyTo,
      mentions: parsed.mentions,
      sentVia: parsed.sentVia,
      attachments: parsed.attachments,
    });
    res.status(201).json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/groups/:id/messages', requireScope(SCOPES.GROUPS_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const groupId = p(req, 'id');
    const unreadOnly = q(req, 'unreadOnly') !== 'false';
    const markRead = q(req, 'markRead') === 'true';
    const rawLimit = parseInt(q(req, 'limit') || '10');
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 10;
    const before = q(req, 'before') || undefined;

    const result = await groups.getGroupInbox({
      email,
      groupId,
      unreadOnly,
      markRead,
      limit,
      before,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/groups/messages/:messageId', requireScope(SCOPES.GROUPS_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const messageId = p(req, 'messageId');
    const groupId = q(req, 'groupId') || undefined;
    const result = await groups.getGroupMessage({ email, messageId, groupId });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.get('/groups/:id/members', requireScope(SCOPES.GROUPS_READ), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const groupId = p(req, 'id');
    const result = await groups.manageGroupMembers({
      email,
      groupId,
      action: 'list',
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/groups/:id/members', requireScope(SCOPES.GROUPS_WRITE), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const groupId = p(req, 'id');
    const { email: targetEmail } = req.body as { email: string };
    const result = await groups.manageGroupMembers({
      email,
      groupId,
      action: 'add',
      targetEmail,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.delete('/groups/:id/members/:email', requireScope(SCOPES.GROUPS_WRITE), async (req: Request, res: Response) => {
  try {
    // PST-2026-012: destructive group_members action requires an explicit
    // confirm:true flag in the request body. This is the handler-side
    // backstop behind the MCP `destructiveHint: true` annotation — a
    // misbehaving MCP client that ignores the annotation (or a direct
    // REST caller) cannot drop members silently. The confirm field must
    // be carried through the proxy/tool layer into the request body here.
    const body = (req.body ?? {}) as { confirm?: unknown };
    if (body.confirm !== true) {
      res.status(400).json({
        error: 'confirm_required',
        error_description:
          'group_members action=remove requires confirm:true in the request body. ' +
          'Re-send with { "confirm": true } to proceed.',
      });
      return;
    }
    const email = getDmEmail(req);
    const groupId = p(req, 'id');
    const targetEmail = p(req, 'email');
    const result = await groups.manageGroupMembers({
      email,
      groupId,
      action: 'remove',
      targetEmail,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

router.post('/groups/:id/noted', requireScope(SCOPES.GROUPS_WRITE), async (req: Request, res: Response) => {
  try {
    const email = getDmEmail(req);
    const groupId = p(req, 'id');
    const { threadId } = req.body as { threadId: string };
    if (!threadId) {
      res.status(400).json({ error: 'threadId is required' });
      return;
    }
    const result = await groups.noteGroupThread({
      email,
      groupId,
      threadId,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: safeError(err) });
  }
});

export default router;
