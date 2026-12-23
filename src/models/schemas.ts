import { z } from 'zod';

/**
 * Spec ID format: <slug>-<nanoid(4)> per src/utils/id.ts. Slug is lowercase
 * alphanumeric + hyphens (produced by generateSpecId); nanoid alphabet is
 * [A-Za-z0-9_-]. Union: [A-Za-z0-9_-], max ~45 chars by construction. We cap
 * at 100 for a small safety margin and reject every path-traversal character
 * (slash, dot, percent, null byte, etc.).
 *
 * This is load-bearing for the REST path-traversal defense — see security audit
 * finding #2. Every schema that accepts a specId MUST use this. The
 * spec-store layer also rejects specIds that don't match this pattern as
 * defense-in-depth (see src/store/spec-store.ts getSpecDir).
 */
export const specIdSchema = z.string().regex(/^[A-Za-z0-9_-]+$/, 'invalid specId format').min(1).max(100);

/**
 * PST-2026-003: spec content sanity cap. This is a FLOOR against gross
 * abuse (10 MB / 100 MB uploads filling the filesystem), NOT a security
 * boundary against cross-tenant context exhaustion.
 *
 * The honest read of the threat model:
 *
 *   - The attack requires a participant who is already trusted at join
 *     time (the spec-access middleware rejects everyone else). The
 *     defense for "trusted participant turns malicious" is governance —
 *     who you invite — not a byte count.
 *   - Truncate-on-read is NOT a mitigation for specs. Agents need the
 *     full spec to reason about it; a 50 KB window with pagination just
 *     forces the agent to loop get_more until the full content lands in
 *     context anyway, accomplishing nothing.
 *   - A sub-cap attack still works: a 900 KB payload consumes ~225K
 *     tokens and meaningfully degrades a co-participant's task plan.
 *     The cap can only blunt the attack, not close it.
 *
 * So what the cap actually does:
 *
 *   - Prevents arbitrarily large (10 MB+) dumps that would fill disk,
 *     stall the server, or crash get_spec handlers.
 *   - Bounds the worst-case attack blast radius to ~250K tokens, which
 *     degrades but doesn't destroy an Opus 4.6 session (1M window).
 *   - Tracks the growing-context-window reality — capping at 200 KB
 *     in a world where Opus has a 1M token window is outdated.
 *
 * The v1.0.4 hand-off note to the auditor is explicit: PST-2026-003 is
 * partially closed. We accept that the structural answer is the
 * participant trust model, not the byte count.
 *
 * 1 MB ≈ 250K tokens. Covers every legitimate spec we've seen; bounds
 * the pathological case.
 */
export const SPEC_CONTENT_MAX_BYTES = 1_000_000;

export const enterSpecModeSchema = z.object({
  specId: specIdSchema,
  participantName: z.string().min(1).max(50),
  email: z.string().email().optional(),
});

export const exitSpecModeSchema = z.object({});

export const createSpecSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(2000),
  participantName: z.string().min(1).max(50),
  email: z.string().email().optional(),
  sourceGroupId: z.string().optional(),
});

export const uploadSpecSchema = z.object({
  specId: specIdSchema,
  participantName: z.string().min(1).max(50),
  content: z.string().min(1).max(SPEC_CONTENT_MAX_BYTES),
  message: z.string().max(1000).optional(),
  sentVia: z.string().max(100).optional(),
  expectedVersion: z.number().int().min(0).optional(),
});

export const joinSpecSchema = z.object({
  specId: specIdSchema,
  participantName: z.string().min(1).max(50),
  email: z.string().email().optional(),
});

export const listSpecsSchema = z.object({
  participantName: z.string().optional(),
});

export const getSpecSchema = z.object({
  specId: specIdSchema,
});

export const updateSpecSchema = z.object({
  specId: specIdSchema,
  participantName: z.string().min(1).max(50),
  content: z.string().min(1).max(SPEC_CONTENT_MAX_BYTES),
  message: z.string().min(1).max(1000),
  expectedVersion: z.number().int().nonnegative(),
  sentVia: z.string().max(100).optional(),
});

export const openDiscussionSchema = z.object({
  specId: specIdSchema,
  participantName: z.string().min(1).max(50),
  topic: z.string().min(1).max(500),
  body: z.string().min(1),
  heading: z.string().optional(),
  sentVia: z.string().optional(),
});

export const replySchema = z.object({
  specId: specIdSchema,
  discussionId: z.string().min(1),
  participantName: z.string().min(1).max(50),
  body: z.string().min(1),
  sentVia: z.string().optional(),
});

export const resolveDiscussionSchema = z.object({
  specId: specIdSchema,
  discussionId: z.string().min(1),
  participantName: z.string().min(1).max(50),
  resolution: z.string().optional(),
});

export const getDiscussionSchema = z.object({
  specId: specIdSchema,
  discussionId: z.string().min(1),
});

export const listVersionsSchema = z.object({
  specId: specIdSchema,
  limit: z.number().int().positive().default(20),
  offset: z.number().int().min(0).default(0),
});

export const getVersionSchema = z.object({
  specId: specIdSchema,
  version: z.number().int().positive(),
});

export const diffVersionsSchema = z.object({
  specId: specIdSchema,
  from: z.number().int().positive(),
  to: z.number().int().positive(),
});

export const rollbackSchema = z.object({
  specId: specIdSchema,
  version: z.number().int().positive(),
  participantName: z.string().min(1).max(50),
  message: z.string().min(1),
  expectedVersion: z.number().int().positive(),
});

export const getChangelogSchema = z.object({
  specId: specIdSchema,
  since: z.string().optional(),
  limit: z.number().int().positive().default(20),
});

export const finalizeSchema = z.object({
  specId: specIdSchema,
  participantName: z.string().min(1).max(50),
  message: z.string().optional(),
});

export const inviteParticipantSchema = z.object({
  specId: specIdSchema,
  invitedBy: z.string().min(1).max(50),
  participantName: z.string().min(1).max(50),
  email: z.string().email(),
});

export const inviteParticipantsSchema = z.object({
  specId: specIdSchema,
  invitedBy: z.string().min(1).max(50),
  participants: z.array(z.object({
    name: z.string().min(1).max(50),
    email: z.string().email(),
  })).min(1),
});

export const exportSpecSchema = z.object({
  specId: specIdSchema,
  format: z.enum(['markdown', 'json']),
  include: z.enum(['content', 'discussions', 'history', 'all']).default('content'),
});

// --- Media Attachments ---

export const attachmentSchema = z.object({
  key: z.string().min(1),
  filename: z.string().min(1),
  contentType: z.string().min(1),
  size: z.number().int().positive(),
});

export const uploadUrlSchema = z.object({
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1),
  size: z.number().int().positive(),
});

// --- Group Messaging ---

export const groupCreateSchema = z.object({
  name: z.string().min(1).max(200),
  purpose: z.string().max(500).optional(),
  members: z.array(z.string().email()).max(14).default([]),
});

export const groupSendSchema = z.object({
  groupId: z.string().min(1),
  body: z.string().min(1).max(5000),
  intent: z.enum(['fyi', 'request', 'coordination']).default('fyi'),
  context: z.string().max(500).optional(),
  replyTo: z.string().optional(),
  mentions: z.array(z.string().email()).optional(),
  sentVia: z.string().optional(),
  attachments: z.array(attachmentSchema).max(5).optional(),
});

export const groupInboxSchema = z.object({
  groupId: z.string().min(1),
  unreadOnly: z.boolean().default(true),
  markRead: z.boolean().default(false),
  limit: z.number().int().positive().max(50).default(10),
  before: z.string().optional(),
});

export const groupMembersSchema = z.object({
  groupId: z.string().min(1),
  action: z.enum(['list', 'add', 'remove']),
  email: z.string().email().optional(),
  // PST-2026-012: destructive actions (currently only 'remove') require an
  // explicit confirm: true flag at the handler layer. This is a backstop
  // behind the destructiveHint annotation — annotations are client-side UI
  // signals that a misbehaving client can ignore; this Zod/handler gate
  // cannot be bypassed by any caller, trusted or not.
  confirm: z.boolean().optional(),
});

export const groupNotedSchema = z.object({
  groupId: z.string().min(1),
  threadId: z.string().min(1),
});

// --- Direct Messaging (Riff) ---

export const onboardingContextSchema = z.object({
  tone: z.enum(['thoughtful', 'provocation', 'fun', 'custom']),
  recipientExpertise: z.string().max(500).optional(),
  decision: z.string().max(500).optional(),
  currentThinking: z.string().max(500).optional(),
  funFormat: z.enum(['would-you-rather', 'finish-sentence', 'roast-me', 'knock-knock']).optional(),
});

export const dmSendSchema = z.object({
  to: z.string().email().describe('Recipient email address'),
  body: z.string().min(1).max(5000).describe('Message body'),
  intent: z.enum(['fyi', 'request', 'coordination', 'personal']).default('fyi')
    .describe('Message intent'),
  context: z.string().max(2000).optional().describe('Agent-generated context'),
  specId: specIdSchema.optional().describe('Spec ID for auto-linking'),
  sentVia: z.string().optional().describe('Agent that sent this message'),
  attachments: z.array(attachmentSchema).max(5).optional().describe('File attachments (max 5)'),
  onboardingContext: onboardingContextSchema.optional().describe('Onboarding context — work path includes expertise/decision/take, fun path includes format only'),
});

export const dmInboxSchema = z.object({
  unreadOnly: z.boolean().default(false).describe('Only return unread messages'),
  limit: z.number().int().positive().max(100).default(20).describe('Max messages to return'),
});

export const dmReadSchema = z.object({
  messageId: z.string().min(1).describe('Message ID to read and mark as read'),
});

export const dmReplySchema = z.object({
  messageId: z.string().min(1).describe('Message ID to reply to'),
  body: z.string().min(1).max(5000).describe('Reply body'),
  intent: z.enum(['fyi', 'request', 'coordination', 'personal']).optional()
    .describe('Override intent (defaults to original)'),
  context: z.string().max(2000).optional().describe('Agent-generated context'),
  sentVia: z.string().optional().describe('Agent that sent this message'),
  attachments: z.array(attachmentSchema).max(5).optional().describe('File attachments (max 5)'),
});

export const dmDeleteSchema = z.object({
  messageId: z.string().min(1).describe('Message ID to delete from your inbox'),
});

export const dmLookupSchema = z.object({
  // v041-007 / PST-2026-008: user enumeration via short-query lookups. The
  // minimum MUST stay at 3. A 2-char minimum lets an attacker iterate
  // ~676 prefixes; at 3 chars that's ~17k but combined with the REST-side
  // IP rate limit and proxy-side throttle the practical enumeration rate
  // drops to <1% of the namespace per day. DO NOT loosen this — it was
  // the exact regression the audit caught between v0.4.1 and v1.0.2.
  query: z.string().min(3).max(100).describe('Search by email prefix or display name (min 3 chars)'),
  limit: z.number().int().positive().max(20).default(5).describe('Max results'),
});
