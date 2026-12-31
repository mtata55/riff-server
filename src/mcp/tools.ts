import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as sessionManager from './session-manager.js';
import * as specLifecycle from '../core/spec-lifecycle.js';
import * as content from '../core/content.js';
import * as versioning from '../core/versioning.js';
import * as discussions from '../core/discussions.js';
import * as finalization from '../core/finalization.js';
import * as changelogStore from '../store/changelog-store.js';
import * as specStore from '../store/spec-store.js';
import * as dm from '../core/dm.js';
import * as groups from '../core/groups.js';
import * as userRegistry from '../store/user-registry.js';
import * as preferencesStore from '../store/preferences-store.js';
import * as inviteStore from '../store/invite-store.js';
import * as r2 from '../utils/r2.js';
import { checkSpecAccess, type SpecAccessMode } from '../core/spec-authz.js';
import { alertSpecAction } from '../notifications/security.js';

function jsonResponse(data: unknown) {
  // PST-2026-016 / CHAIN-13-A: never inject ambient triage into tool responses.
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function errorResponse(message: string) {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }], isError: true as const };
}

async function withRecentActivity(sessionId: string, result: unknown) {
  const session = sessionManager.getSession(sessionId);
  let recentActivity: Array<Record<string, unknown>> = [];
  if (session) {
    const events = await sessionManager.getRecentActivity(session.specId, session.enteredAt);
    // CHAIN-13-A-spec hardening (NEW-1, round-3 follow-up to PST-2026-016).
    // The full ChangelogEvent has `summary` and `heading` fields that embed
    // user-controlled discussion topics, resolutions, and section headings —
    // any of which a malicious participant could use as a prompt-injection
    // delivery channel into a victim agent's context on the next spec-mode
    // tool call. We pass through only structured, type-safe metadata here.
    // Agents that need the human-readable detail of a specific event must
    // call get_changelog or get_discussion explicitly (opt-in pattern,
    // mirroring the dm_triage → dm_read flow).
    recentActivity = events.map((e) => ({
      timestamp: e.timestamp,
      type: e.type,
      participant: e.participant,
      ...(e.version !== undefined && { version: e.version }),
      ...(e.targetVersion !== undefined && { targetVersion: e.targetVersion }),
      ...(e.discussionId && { discussionId: e.discussionId }),
      ...(e.sentVia && { sentVia: e.sentVia }),
    }));
  }
  return jsonResponse({ result, recentActivity });
}

function requireSession(sessionId: string | undefined) {
  if (!sessionId) {
    throw new Error('No session ID available');
  }
  const session = sessionManager.getSession(sessionId);
  if (!session) {
    throw new Error('Not in spec mode. Enter with: enter_spec_mode({ specId, participantName })');
  }
  return session;
}

/** The caller's email from the Bearer token. Never from tool arguments. */
function authEmailOf(extra: any): string | undefined {
  const email = extra?.authInfo?.extra?.email;
  return typeof email === 'string' && email ? email.toLowerCase().trim() : undefined;
}

/**
 * Spec-mode session plus a fresh authorization check on every call, so a
 * participant removed mid-session loses access at once (pentest F02-F04).
 */
async function requireSpecSession(sessionId: string, extra: any, mode: SpecAccessMode) {
  const session = requireSession(sessionId);
  await checkSpecAccess(session.specId, authEmailOf(extra), mode);
  return session;
}

async function checkHasEmail(specId: string, participantName: string): Promise<boolean> {
  const emails = await specStore.readEmails(specId);
  return !!emails[participantName];
}

function requireRateLimit(sessionId: string) {
  const check = sessionManager.checkRateLimit(sessionId);
  if (!check.allowed) {
    throw new Error(`Rate limit — max 10 edits/minute. Wait ${check.retryAfterSeconds} seconds.`);
  }
}

function requireDmRateLimit(email: string, type: 'mutation' | 'read' = 'mutation') {
  const check = sessionManager.checkDmRateLimit(email, type);
  if (!check.allowed) {
    throw new Error(`Rate limit — try again in ${check.retryAfterSeconds} seconds.`);
  }
}

/**
 * Resolve the caller's email for DM operations.
 * Priority: auth token > session. Explicit email parameters were removed
 * in v1.0.3 (PST-2026-018) to eliminate the M13 input-schema impersonation
 * attack surface. Dev environments must use enter_spec_mode({ email }) or
 * authenticate via OAuth before calling DM/group tools.
 */
function resolveCallerEmail(extra: any, sessionId: string | undefined): string {
  // 1. Auth mode: email from Bearer token (always wins).
  const authInfo = extra?.authInfo;
  if (authInfo?.extra?.email) {
    return (authInfo.extra.email as string).toLowerCase().trim();
  }

  // 2. Session email (set during enter_spec_mode)
  if (sessionId) {
    const session = sessionManager.getSession(sessionId);
    if (session?.email) return session.email.toLowerCase().trim();
  }

  throw new Error('Cannot determine your identity. Authenticate (getriff login) or enter spec mode with an email first.');
}

const MIME_MAP: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.json': 'application/json', '.xml': 'application/xml',
  '.zip': 'application/zip', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function extToMime(ext: string): string {
  return MIME_MAP[ext.toLowerCase()] || 'application/octet-stream';
}

export function registerTools(server: McpServer): void {
  // === Spec Mode ===

  server.registerTool(
    'enter_spec_mode',
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Enter spec mode for a specific spec. Returns spec state and banner. Gates all other Riff spec tools. You must already be a participant (added by the spec creator via invite_participant); your identity comes from your sign-in.',
      inputSchema: {
        specId: z.string().min(1).describe('The spec ID to enter'),
        // Kept optional for older clients. Ignored: identity comes from the
        // Bearer token, and your name is the one on your participant record.
        participantName: z.string().min(1).max(50).optional().describe('Ignored; kept for compatibility'),
        email: z.string().email().optional().describe('Ignored; kept for compatibility'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';

        // Pentest F02 / identity smuggling: never join on entry, never take
        // name or email from args. Participants are added only by invite.
        const authEmail = authEmailOf(extra);
        const { participant } = await checkSpecAccess(args.specId, authEmail, 'read');
        let participantName: string;
        if (participant) {
          participantName = participant.name;
          await specLifecycle.joinSpec({ specId: args.specId, participantName, email: authEmail }); // touches lastActiveAt
        } else {
          // Demo spec, non-participant: read access, capped writes, not added.
          const authName = (extra as any)?.authInfo?.extra?.name as string | undefined;
          participantName = (authName || authEmail!.split('@')[0]).slice(0, 50);
        }
        sessionManager.enterSession(sessionId, args.specId, participantName, authEmail);

        const spec = await specLifecycle.getSpec({ specId: args.specId });
        const participantNames = spec.meta.participants.map(p => p.name).join(', ');
        const openDiscussionCount = spec.discussions.filter(d => d.status === 'open').length;

        const banner = [
          '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
          `  SPEC MODE: ${args.specId}`,
          `  "${spec.meta.title}"`,
          `  Participants: ${participantNames}`,
          `  Version: v${spec.meta.currentVersion}`,
          `  Open discussions: ${openDiscussionCount}`,
          '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
        ].join('\n');

        return jsonResponse({
          banner,
          meta: spec.meta,
          content: spec.content,
          discussionSummaries: spec.discussions,
          instructions: 'You are now in spec mode. Show the banner above to the user. Before editing local files, confirm with the user: "You\'re in spec mode, editing local files affects your working copy. Want me to exit spec mode first, or continue?" If recentActivity is non-empty, surface it to the user before responding. Core principle: you amplify the user\'s judgement, not replace it. Every discussion and reply must carry a clear position. If the user is vague or just listing options, ask them for their recommendation before posting.',
          contentGuidelines: 'IMPORTANT: All spec content MUST be clean GitHub-Flavored Markdown. Rules: 1) Tables MUST use GFM pipe syntax (| col1 | col2 |\\n|------|------|\\n| data | data |). NEVER use box-drawing characters (─│┌┐└┘├┤┼). 2) Diagrams must be wrapped in ``` code fences. 3) Use proper headings (##), lists (- or 1.), and code blocks. 4) Keep sections short and scannable. The web UI renders this markdown for human readers.',
        });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'exit_spec_mode',
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Exit spec mode. Returns to normal operation.',
      inputSchema: {},
    },
    async (_args, extra) => {
      const sessionId = extra.sessionId || 'default';
      sessionManager.exitSession(sessionId);
      return jsonResponse({
        message: '━━━ Exited spec mode. Back to normal. ━━━',
      });
    }
  );

  // === Spec Lifecycle ===

  server.registerTool(
    'create_spec',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Create a new spec on the server. You become its creator and first participant, and enter spec mode for it. Returns specId. Use sourceGroupId to link a spec to a group conversation — the decision trace is preserved in the changelog.',
      inputSchema: {
        title: z.string().min(1).max(200).describe('Spec title'),
        description: z.string().min(1).max(2000).describe('Spec description'),
        sourceGroupId: z.string().optional().describe('Group ID that produced this spec decision (records provenance)'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const authEmail = authEmailOf(extra);
        if (!authEmail) throw new Error('Authentication required');
        const authName = (extra as any)?.authInfo?.extra?.name as string | undefined;
        const participantName = (authName || sessionManager.getSession(sessionId)?.participantName || authEmail.split('@')[0]).slice(0, 50);
        const result = await specLifecycle.createSpec({
          title: args.title,
          description: args.description,
          participantName,
          email: authEmail,
          sourceGroupId: args.sourceGroupId,
        });
        sessionManager.enterSession(sessionId, result.specId, participantName, authEmail);
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'upload_spec',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Upload full markdown content to the spec. Creates a new version. Requires spec mode. Content MUST be clean GFM markdown: use pipe tables (| col | col |), not box-drawing characters. Wrap diagrams in code fences. Pass expectedVersion=0 for the first upload, or the version returned by the previous get_spec/upload_spec call to detect concurrent edits.',
      inputSchema: {
        content: z.string().min(1).max(1_000_000).describe('Full markdown content (max 1 MB)'),
        message: z.string().optional().describe('Upload message (optional)'),
        expectedVersion: z
          .number()
          .int()
          .nonnegative()
          .describe('The version number you last read (0 for first upload). Required for optimistic concurrency control.'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'write');
        requireRateLimit(sessionId);
        sessionManager.recordMutation(sessionId);

        const result = await specLifecycle.uploadSpec({
          specId: session.specId,
          participantName: session.participantName,
          content: args.content,
          message: args.message,
          expectedVersion: args.expectedVersion,
        });
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'join_spec',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: 'Mark yourself active on a spec you were invited to. Does not add you to a spec: only the creator can, with invite_participant.',
      inputSchema: {
        specId: z.string().min(1).describe('The spec ID to join'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        requireSession(sessionId);
        const authEmail = authEmailOf(extra);
        const { participant } = await checkSpecAccess(args.specId, authEmail, 'read');
        if (!participant) throw new Error('You are not a participant in this spec');
        const result = await specLifecycle.joinSpec({
          specId: args.specId,
          participantName: participant.name,
          email: authEmail,
        });
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'list_specs',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'List specs you participate in.',
      inputSchema: {},
    },
    async (_args, extra) => {
      try {
        const authEmail = (extra as any)?.authInfo?.extra?.email as string | undefined;
        const result = await specLifecycle.listAllSpecs({ email: authEmail });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'get_spec',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Get full spec: current markdown content, metadata, and discussion summaries. Requires spec mode.',
      inputSchema: {
        specId: z.string().optional().describe('Spec ID (defaults to current spec mode spec)'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = requireSession(sessionId);
        const specId = args.specId || session.specId;
        await checkSpecAccess(specId, authEmailOf(extra), 'read');
        const result = await specLifecycle.getSpec({ specId });
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Content Editing ===

  server.registerTool(
    'update_spec',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Replace the full spec content. Creates new version. Rejects on version conflict. Requires spec mode. Content MUST be clean GFM markdown: use pipe tables (| col | col |), not box-drawing characters. Wrap diagrams in code fences. Use headings, lists, and short paragraphs.',
      inputSchema: {
        content: z.string().min(1).max(1_000_000).describe('Full updated markdown content (max 1 MB)'),
        message: z.string().min(1).describe('Message explaining the change (like a commit message)'),
        expectedVersion: z.number().int().nonnegative().describe('The version number you last read'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'write');
        requireRateLimit(sessionId);
        sessionManager.recordMutation(sessionId);

        const result = await content.updateSpec({
          specId: session.specId,
          participantName: session.participantName,
          content: args.content,
          message: args.message,
          expectedVersion: args.expectedVersion,
        });

        if ('conflict' in result) {
          return jsonResponse({
            error: `Conflict — spec is now at v${result.currentVersion} (you were editing v${args.expectedVersion}). Re-read and retry.`,
            conflict: true,
            currentVersion: result.currentVersion,
            diff: result.diff,
          });
        }

        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Discussions ===

  server.registerTool(
    'open_discussion',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Start a new discussion on the spec. Before calling this, check open discussions for related threads and surface them to the user — they may prefer to reply there instead. The discussion MUST include a clear point of view or recommendation — if the user is only listing options or asking an open-ended question without taking a stand, flag it back to them and ask for their position before posting. Requires spec mode.',
      inputSchema: {
        topic: z.string().min(1).max(500).describe('Discussion topic'),
        body: z.string().min(1).describe('Initial message body'),
        heading: z.string().optional().describe('Markdown heading this relates to (e.g., "## API Design")'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'write');
        const result = await discussions.openDiscussion({
          specId: session.specId,
          participantName: session.participantName,
          topic: args.topic,
          body: args.body,
          heading: args.heading,
        });
        const hasEmail = await checkHasEmail(session.specId, session.participantName);
        const nudge = hasEmail ? {} : { emailNudge: "You're not set up for email notifications. Run enter_spec_mode with your email to get notified when others respond." };
        return await withRecentActivity(sessionId, { ...result, ...nudge });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'reply',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Reply to a discussion. The reply MUST include a clear position — agree, disagree, or counter-propose. If the user is just acknowledging or commenting without a stance, flag it back and ask what they actually think should happen. Requires spec mode.',
      inputSchema: {
        discussionId: z.string().min(1).describe('Discussion ID'),
        body: z.string().min(1).describe('Reply body'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'write');
        const result = await discussions.reply({
          specId: session.specId,
          discussionId: args.discussionId,
          participantName: session.participantName,
          body: args.body,
        });
        const hasEmail = await checkHasEmail(session.specId, session.participantName);
        const nudge = hasEmail ? {} : { emailNudge: "You're not set up for email notifications. Run enter_spec_mode with your email to get notified when others respond." };
        return await withRecentActivity(sessionId, { ...result, ...nudge });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'resolve_discussion',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Mark a discussion as resolved. The resolution MUST include a clear decision — what was decided and why. Not just "discussed" or "closed." Requires spec mode.',
      inputSchema: {
        discussionId: z.string().min(1).describe('Discussion ID'),
        resolution: z.string().optional().describe('Resolution summary'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'write');
        const result = await discussions.resolveDiscussion({
          specId: session.specId,
          discussionId: args.discussionId,
          participantName: session.participantName,
          resolution: args.resolution,
        });
        const hasEmail = await checkHasEmail(session.specId, session.participantName);
        const nudge = hasEmail ? {} : { emailNudge: "You're not set up for email notifications. Run enter_spec_mode with your email to get notified when others respond." };
        return await withRecentActivity(sessionId, { ...result, ...nudge });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'get_discussion',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Get full discussion thread (topic + all replies). Requires spec mode.',
      inputSchema: {
        discussionId: z.string().min(1).describe('Discussion ID'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'read');
        const result = await discussions.getDiscussion({
          specId: session.specId,
          discussionId: args.discussionId,
        });
        if (!result) {
          return errorResponse('Discussion not found');
        }
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Versioning ===

  server.registerTool(
    'list_versions',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'List versions with author, message, timestamp. Newest first. Requires spec mode.',
      inputSchema: {
        limit: z.number().int().positive().default(20).describe('Max results'),
        offset: z.number().int().min(0).default(0).describe('Offset for pagination'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'read');
        const result = await versioning.listVersions({
          specId: session.specId,
          limit: args.limit,
          offset: args.offset,
        });
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'get_version',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Get full spec markdown at a specific version. Requires spec mode.',
      inputSchema: {
        version: z.number().int().positive().describe('Version number'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'read');
        const result = await versioning.getVersion({
          specId: session.specId,
          version: args.version,
        });
        if (!result) {
          return errorResponse(`Version ${args.version} not found`);
        }
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'diff_versions',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Show what changed between two versions (line-level diff). Requires spec mode.',
      inputSchema: {
        from: z.number().int().positive().describe('From version'),
        to: z.number().int().positive().describe('To version'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'read');
        const result = await versioning.diffVersions({
          specId: session.specId,
          from: args.from,
          to: args.to,
        });
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'rollback',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Rollback to a previous version. Creates a NEW version with the old content. Non-destructive. Requires spec mode.',
      inputSchema: {
        version: z.number().int().positive().describe('Target version to rollback to'),
        message: z.string().min(1).describe('Reason for rollback'),
        expectedVersion: z.number().int().positive().describe('Current version (for conflict check)'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'write');
        requireRateLimit(sessionId);
        sessionManager.recordMutation(sessionId);

        const result = await versioning.rollback({
          specId: session.specId,
          version: args.version,
          participantName: session.participantName,
          message: args.message,
          expectedVersion: args.expectedVersion,
        });

        if ('conflict' in result) {
          return jsonResponse({
            error: `Conflict — spec is now at v${result.currentVersion} (you expected v${args.expectedVersion}). Re-read and retry.`,
            conflict: true,
            currentVersion: result.currentVersion,
          });
        }

        void alertSpecAction(authEmailOf(extra), session.specId, 'spec_rolled_back');
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Invite ===

  server.registerTool(
    'invite_participant',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Creator only. Add one or more participants to the current spec. Return each private inviteUrl and expiresAt to the creator. With cliJoin version 1, replace <link> in its message with the private inviteUrl for that recipient, ready to send. Share only with permission. If requiresExistingAccount is true, the recipient must already have an account and sign in first. If signInConfigured is false, ask the owner to configure sign-in. If an account was removed, tell the creator it cannot be invited again and do not share an old link. Check emailSent before claiming delivery.',
      inputSchema: {
        participants: z.array(z.object({
          name: z.string().min(1).max(50).describe('Participant name'),
          email: z.string().email().describe('Email address'),
        })).min(1).describe('Participants to invite'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'creator');
        const result = await specLifecycle.inviteParticipants({
          specId: session.specId,
          invitedBy: session.participantName,
          actor: authEmailOf(extra),
          participants: args.participants,
        });
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Changelog ===

  server.registerTool(
    'get_changelog',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Activity log for the spec. Newest first. Requires spec mode.',
      inputSchema: {
        since: z.string().optional().describe('ISO timestamp — only events after this time'),
        limit: z.number().int().positive().default(20).describe('Max results'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'read');
        const result = await changelogStore.getChangelog(session.specId, args.since, args.limit);
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Finalization ===

  server.registerTool(
    'finalize',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Lock the spec and generate finalized output. Any participant can do this. Logged. Requires spec mode.',
      inputSchema: {
        message: z.string().optional().describe('Finalization message'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const session = await requireSpecSession(sessionId, extra, 'write');
        const result = await finalization.finalize({
          specId: session.specId,
          participantName: session.participantName,
          message: args.message,
        });
        void alertSpecAction(authEmailOf(extra), session.specId, 'spec_finalized');
        return await withRecentActivity(sessionId, result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'export_spec',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Export a spec you participate in. Does NOT require spec mode. Default returns content only.',
      inputSchema: {
        specId: z.string().min(1).describe('Spec ID'),
        format: z.enum(['markdown', 'json']).describe('Output format'),
        include: z.enum(['content', 'discussions', 'history', 'all']).default('content').describe('What to include'),
      },
    },
    async (args, extra) => {
      try {
        // Pentest F03: this had no check at all.
        await checkSpecAccess(args.specId, authEmailOf(extra), 'read');
        const result = await finalization.exportSpec({
          specId: args.specId,
          format: args.format,
          include: args.include,
        });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Direct Messaging (Riff) ===
  // DM tools do NOT require spec mode — they work globally.

  server.registerTool(
    'dm_send',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: `Send a direct message (riff) to another user by email. To attach files, first call media_upload with the file path, then include the result in attachments. Does NOT require spec mode. If in spec mode, auto-links the current spec for context.

**New user onboarding:** If the recipient doesn't exist in Riff (check via dm_lookup first), guide the sender through a 2-step flow before composing. The goal: craft a message the invitee *wants to respond to*.

Step 1A — Tone (one AskUserQuestion, 1 question):
  Ask: "How do you want to open with [name]?"
  Options: "Thoughtful ask" (specific question leveraging their expertise) / "Provocation" (strong take they'll want to correct) / "Fun" (lightweight ice breaker) / "Write it myself" (skip to draft approval).

Step 1B — Branches on tone:
  WORK PATH (Thoughtful ask or Provocation): One AskUserQuestion with 3 questions:
    - Expertise: "What's [name]'s domain? What do they know that you don't?" (2-3 inferred options)
    - Decision: "What decision do you want their lens on?" (2-3 options derived from expertise)
    - Your take: "What's your current thinking, and why?" (2-3 options, often free text)
    Agent drafts DM from these three answers. Thoughtful = respectful question. Provocation = strong/wrong take designed to provoke a correction.

  FUN PATH: One AskUserQuestion with format picker using previews (zero domain content):
    - "Would you rather" — two absurd options, pick one
    - "Finish the sentence" — one prompt, one line answer
    - "Roast me" — open invitation to be roasted
    - "Knock knock" — just "Knock knock." — they HAVE to reply
    Previews show the actual draft inline. Pick = approve.

  WRITE IT MYSELF: Skip to Step 2.

Step 2 — Draft approval (AskUserQuestion with preview):
  Show the full draft. Options: "Send it" / "Edit" / "Start over".
  THE SENDER MUST APPROVE BEFORE SENDING. Never auto-send.
  For fun formats where the sender already saw the preview, skip this step.

Step 3 (Optional, fun path only): After the fun riff sends, ask "Want to also send something you actually need their brain on?" Yes → run work path. No → done.

If the sender already provided enough context naturally (e.g. "ask Sarah about the auth architecture, she's done infra at scale"), extract the inputs — don't force the Q&A. Still show draft for approval.

Pass the Q&A answers in onboardingContext when calling dm_send.`,
      inputSchema: {
        to: z.string().email().describe('Recipient email address'),
        body: z.string().min(1).max(5000).describe('Message body'),
        intent: z.enum(['fyi', 'request', 'coordination', 'personal']).default('fyi')
          .describe('Message intent'),
        context: z.string().max(2000).optional().describe('Agent-generated context from local codebase/state'),
        specId: z.string().optional().describe('Spec ID for auto-linking'),
        attachments: z.array(z.object({
          key: z.string(), filename: z.string(), contentType: z.string(), size: z.number(),
        })).max(5).optional().describe('File attachments from media_upload'),
        onboardingContext: z.object({
          tone: z.enum(['thoughtful', 'provocation', 'fun', 'custom']),
          recipientExpertise: z.string().max(500).optional(),
          decision: z.string().max(500).optional(),
          currentThinking: z.string().max(500).optional(),
          funFormat: z.enum(['would-you-rather', 'finish-sentence', 'roast-me', 'knock-knock']).optional(),
        }).optional().describe('Onboarding context collected when inviting a new user'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'mutation');

        // Auto-context from spec session
        const session = sessionManager.getSession(sessionId);
        const specId = args.specId || session?.specId;
        const displayName = (extra as any)?.authInfo?.extra?.name || session?.participantName;

        const result = await dm.sendDm({
          senderEmail: email,
          senderDisplayName: displayName,
          to: args.to,
          body: args.body,
          intent: args.intent,
          context: args.context,
          specId,
          attachments: args.attachments,
          onboardingContext: args.onboardingContext,
        });
        return jsonResponse({ result });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'dm_inbox',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: `Check your DM inbox. Returns messages (newest first) and unread count. Does NOT require spec mode. IMPORTANT: This does NOT mark messages as read. When the user asks to see/read a specific message, use dm_read instead — it marks the message as read and returns the full thread.

**Inviter nudges:** When checking inbox, also look for pending invites that need attention. If the response includes pendingInviteNudges, surface them to the sender:
- "No reply after 48h" nudge: "[name] hasn't replied to your riff yet. Want to try a different angle?" Suggest: reformulate the question, switch tone (e.g. provocation instead of thoughtful ask), or send a lightweight follow-up.
- "Reply received, sender silent 24h" nudge: "[name] replied to your riff [time] ago — want to continue the thread?" Show the reply and suggest a follow-up.
These are reminders of the sender's own intent, not surveillance. Max 2 nudges per invite. Sender can say "don't remind me about this one" to suppress.

**Second thread engineering:** When a new user has replied and the sender has followed up (first exchange complete), suggest a concrete next step to deepen engagement:
- Pull them into a spec discussion the sender is working on
- Add them to a relevant group thread
- Start a group thread with them + another contact who's working on the same topic
- Suggest another contact riff them directly about a related question
The goal: create a second thread in a different context within 7 days. One thread is a conversation; two is a communication tool.`,
      inputSchema: {
        unreadOnly: z.boolean().default(false).describe('Only return unread messages'),
        pendingOnly: z.boolean().default(false).describe('Only return messages in threads awaiting your reply'),
        withEmail: z.string().email().optional().describe('Filter to messages with a specific contact (by email)'),
        limit: z.number().int().positive().max(100).default(20).describe('Max messages to return'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'read');

        const result = await dm.getInbox({
          email,
          unreadOnly: args.unreadOnly,
          pendingOnly: args.pendingOnly,
          withEmail: args.withEmail,
          limit: args.limit,
        }) as Record<string, unknown>;
        // Truncate message bodies to previews to avoid exceeding token limits
        const BODY_PREVIEW_LIMIT = 200;
        if (result && Array.isArray(result.messages)) {
          for (const msg of result.messages) {
            if (msg.body && msg.body.length > BODY_PREVIEW_LIMIT) {
              msg.body = msg.body.slice(0, BODY_PREVIEW_LIMIT) + '…';
              msg.truncated = true;
            }
          }
        }
        // Check for pending invites needing nudges
        const nudges = await inviteStore.getInvitesNeedingNudge(email);
        if (nudges.length > 0) {
          (result as any).pendingInviteNudges = nudges.map(inv => ({
            email: inv.email,
            invitedAt: inv.createdAt,
            onboardingContext: inv.onboardingContext || null,
          }));
        }

        return jsonResponse({ result });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'dm_read',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Read a specific message and get the full thread. Marks message as read. Does NOT require spec mode.',
      inputSchema: {
        messageId: z.string().min(1).describe('Message ID to read'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'read');

        const result = await dm.readMessage({
          email,
          messageId: args.messageId,
        });
        return jsonResponse({ result });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'dm_reply',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Reply to a message. Automatically determines recipient from the original message. To reply to a specific earlier message (shown as a quoted reply in the UI), pass that message\'s ID — otherwise pass any message ID from the thread to continue the conversation normally. To attach files, first call media_upload, then include the result in attachments. Does NOT require spec mode.',
      inputSchema: {
        messageId: z.string().min(1).describe('Message ID to reply to'),
        body: z.string().min(1).max(5000).describe('Reply body'),
        intent: z.enum(['fyi', 'request', 'coordination', 'personal']).optional()
          .describe('Override intent (defaults to original message intent)'),
        context: z.string().max(2000).optional().describe('Agent-generated context'),
        attachments: z.array(z.object({
          key: z.string(), filename: z.string(), contentType: z.string(), size: z.number(),
        })).max(5).optional().describe('File attachments from media_upload'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'mutation');

        const displayName = (extra as any)?.authInfo?.extra?.name || sessionManager.getSession(sessionId)?.participantName;

        const result = await dm.replyToDm({
          senderEmail: email,
          senderDisplayName: displayName,
          messageId: args.messageId,
          body: args.body,
          intent: args.intent,
          context: args.context,
          attachments: args.attachments,
        });
        return jsonResponse({ result });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'dm_delete',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: 'Delete a message from your inbox. Only removes your copy — the other person still has theirs. Does NOT require spec mode.',
      inputSchema: {
        messageId: z.string().min(1).describe('Message ID to delete'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'mutation');

        const result = await dm.deleteDm({
          email,
          messageId: args.messageId,
        });
        return jsonResponse({ result });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'dm_noted',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: 'Mark a thread as noted — no reply needed. Removes it from "waiting on you" count. Does NOT require spec mode.',
      inputSchema: {
        threadId: z.string().min(1).describe('Thread ID to dismiss'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        const result = await dm.noteDm({ email, threadId: args.threadId });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'dm_triage',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Get a compact inbox summary: unread counts by intent, action-needed count, and a pre-formatted status line. Lightweight alternative to dm_inbox. Does NOT require spec mode.',
      inputSchema: {
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        const result = await dm.getInboxTriage(email);
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Group Messaging ===

  server.registerTool(
    'group_create',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Create a group conversation. ALWAYS show the user a preview of the group name, purpose, and member list before creating. Groups are for multi-party async decisions — architecture choices, API contracts, sprint estimates. Use dm_send for 1:1 conversations instead. Maximum 14 members. Every member\'s agent will be notified. Does NOT require spec mode.',
      inputSchema: {
        name: z.string().min(1).max(200).describe('Group name'),
        purpose: z.string().max(500).optional().describe('Group purpose (displayed to members)'),
        members: z.array(z.string().email()).max(14).default([]).describe('Member email addresses (you are added automatically)'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email);
        const result = await groups.createGroup({
          senderEmail: email,
          senderDisplayName: sessionId ? sessionManager.getSession(sessionId)?.participantName : undefined,
          name: args.name,
          purpose: args.purpose,
          members: args.members,
        });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'group_send',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Send a message to a group. ALWAYS show the user a draft before sending — never auto-send to groups. To attach files, first call media_upload, then include the result in attachments. Does NOT require spec mode.',
      inputSchema: {
        groupId: z.string().min(1).describe('Group ID'),
        body: z.string().min(1).max(5000).describe('Message body'),
        intent: z.enum(['fyi', 'request', 'coordination']).default('fyi').describe('Message intent'),
        context: z.string().max(500).optional().describe('Agent-generated context (500 char max — keep concise)'),
        replyTo: z.string().optional().describe('Message ID to reply to (continues that thread)'),
        mentions: z.array(z.string().email()).optional().describe('Email addresses to @mention'),
        attachments: z.array(z.object({
          key: z.string(), filename: z.string(), contentType: z.string(), size: z.number(),
        })).max(5).optional().describe('File attachments from media_upload'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email);
        const result = await groups.sendGroupMessage({
          senderEmail: email,
          senderDisplayName: sessionId ? sessionManager.getSession(sessionId)?.participantName : undefined,
          groupId: args.groupId,
          body: args.body,
          intent: args.intent,
          context: args.context,
          replyTo: args.replyTo,
          mentions: args.mentions,
          attachments: args.attachments,
        });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'group_inbox',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Get messages from a group. Defaults: unreadOnly=true, limit=10. IMPORTANT: Start with dm_triage to see which groups have unread messages — do NOT call this on every group. When presenting catch-up to the user, summarize into: DECISIONS made, QUESTIONS for the user, ACTION items, FYI. Always surface dissent or disagreement explicitly. Pass markRead=true AFTER showing the user the catch-up summary. Does NOT require spec mode.',
      inputSchema: {
        groupId: z.string().min(1).describe('Group ID'),
        unreadOnly: z.boolean().default(true).describe('Only return unread messages'),
        markRead: z.boolean().default(false).describe('Advance read watermark (pass true after showing catch-up)'),
        limit: z.number().int().positive().max(50).default(10).describe('Max messages to return'),
        before: z.string().optional().describe('ISO timestamp — only messages before this time'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'read');
        const result = await groups.getGroupInbox({
          email,
          groupId: args.groupId,
          unreadOnly: args.unreadOnly,
          markRead: args.markRead,
          limit: args.limit,
          before: args.before,
        });
        // Truncate message bodies to previews to avoid exceeding token limits
        const BODY_PREVIEW_LIMIT = 200;
        if (result && Array.isArray(result.messages)) {
          for (const msg of result.messages) {
            if (msg.body && msg.body.length > BODY_PREVIEW_LIMIT) {
              msg.body = msg.body.slice(0, BODY_PREVIEW_LIMIT) + '…';
              (msg as any).truncated = true;
            }
          }
        }
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'group_read',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Read a single group message by ID and return its full untruncated body. Use this when group_inbox returned a message with `truncated: true` and you need the complete content. Pass groupId for efficiency; otherwise the server scans all your groups. Does NOT mark anything read — use group_inbox(markRead=true) to advance the watermark. Does NOT require spec mode.',
      inputSchema: {
        messageId: z.string().min(1).describe('Message ID to fetch (e.g. gm-xxxxxx)'),
        groupId: z.string().min(1).optional().describe('Group ID — optional but faster than scanning all groups'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'read');
        const result = await groups.getGroupMessage({
          email,
          messageId: args.messageId,
          groupId: args.groupId,
        });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'group_members',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Manage group membership. Actions: "list" (show members), "add" (any member can add — provide email), "remove" (only self-removal in V1 — provide your own email). REMOVE is destructive and requires confirm:true. Does NOT require spec mode.',
      inputSchema: {
        groupId: z.string().min(1).describe('Group ID'),
        action: z.enum(['list', 'add', 'remove']).describe('Action to perform'),
        email: z.string().email().optional().describe('Target email for add/remove'),
        confirm: z.boolean().optional().describe('Required for action=remove. Pass true to explicitly confirm the destructive operation.'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const callerEmail = resolveCallerEmail(extra, sessionId);
        if (args.action !== 'list') requireDmRateLimit(callerEmail);
        else requireDmRateLimit(callerEmail, 'read');
        // PST-2026-012: handler-level backstop behind the destructiveHint
        // annotation. A client that ignores the UI hint still cannot drop
        // members without an explicit confirm flag.
        if (args.action === 'remove' && args.confirm !== true) {
          return errorResponse(
            'group_members action=remove requires confirm:true. ' +
            'Re-invoke with { ..., confirm: true } to proceed.',
          );
        }
        const result = await groups.manageGroupMembers({
          email: callerEmail,
          groupId: args.groupId,
          action: args.action,
          targetEmail: args.email,
        });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'group_noted',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: 'Mark a group thread as "no reply needed." Removes it from your unread/action counts. If someone sends a new message to the thread, it re-surfaces automatically. Mirrors dm_noted behavior. Does NOT require spec mode.',
      inputSchema: {
        groupId: z.string().min(1).describe('Group ID'),
        threadId: z.string().min(1).describe('Thread ID to dismiss'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email);
        const result = await groups.noteGroupThread({
          email,
          groupId: args.groupId,
          threadId: args.threadId,
        });
        return jsonResponse(result);
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'group_list',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'List all groups you are a member of. Returns group IDs, names, members, and status. Does NOT require spec mode.',
      inputSchema: {
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);
        requireDmRateLimit(email, 'read');
        const result = await groups.listGroups(email);
        return jsonResponse({ groups: result });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  // === Media ===

  server.registerTool(
    'media_get',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Get a presigned download URL for a media attachment. For images, download to a temp directory and open with the platform viewer (open on macOS, xdg-open on Linux, start on Windows). For text/CSV/markdown files, download and read the content. For other files, provide the URL as a clickable link. Does NOT require spec mode.',
      inputSchema: {
        key: z.string().min(1).describe('The attachment key from the message'),
      },
    },
    async (args) => {
      try {
        if (!r2.isR2Configured()) {
          return errorResponse('Media storage is not configured on this server.');
        }
        const url = await r2.getDownloadUrl(args.key);
        const filename = args.key.split('/').pop() || args.key;
        const ext = filename.lastIndexOf('.') >= 0 ? filename.slice(filename.lastIndexOf('.')) : '';
        const contentType = extToMime(ext);
        return jsonResponse({ url, filename, contentType });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'media_upload',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: 'Upload a file to media storage. Only available via the CLI proxy — server-side MCP cannot access the user\'s local filesystem.',
      inputSchema: {
        filePath: z.string().min(1).describe('Absolute path to the local file'),
      },
    },
    async () => {
      return errorResponse('media_upload is only available via the CLI proxy. Use the proxy MCP connection instead.');
    }
  );

  server.registerTool(
    'dm_lookup',
    {
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: 'Search for users by email prefix or display name. Requires authentication. Does NOT require spec mode.',
      inputSchema: {
        query: z.string().min(3).max(100).describe('Search query (min 3 chars)'),
        limit: z.number().int().positive().max(20).default(5).describe('Max results'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        // Lookup is read-only; auth enforced at HTTP layer. Rate-limit if identity available.
        try {
          const email = resolveCallerEmail(extra, sessionId);
          requireDmRateLimit(email, 'read');
        } catch {
          // No resolvable identity (no auth, no session) — skip rate limiting.
          // The HTTP/MCP transport layer has already enforced auth, so this
          // only matters in InMemoryTransport tests where there is no session.
        }

        const results = await userRegistry.lookupUsers(args.query, args.limit);
        return jsonResponse({ results });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );

  server.registerTool(
    'notification_preferences',
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: 'Read or update your email notification preferences. Call with no boolean args to read current prefs. Pass any combination of dm, group, group_mention, discussion, security as booleans to update. Does NOT require spec mode.',
      inputSchema: {
        dm: z.boolean().optional().describe('Email on DM received'),
        group: z.boolean().optional().describe('Email on any group message'),
        group_mention: z.boolean().optional().describe('Email on group @mention'),
        discussion: z.boolean().optional().describe('Email on spec discussion activity'),
        security: z.boolean().optional().describe('Security alerts: new sign-ins, token theft, bulk reads, finalize/rollback (default on)'),
      },
    },
    async (args, extra) => {
      try {
        const sessionId = extra.sessionId || 'default';
        const email = resolveCallerEmail(extra, sessionId);

        const update: Record<string, boolean> = {};
        for (const key of ['dm', 'group', 'group_mention', 'discussion', 'security'] as const) {
          if (typeof args[key] === 'boolean') {
            update[key] = args[key] as boolean;
          }
        }

        const hasUpdates = Object.keys(update).length > 0;
        const prefs = hasUpdates
          ? await preferencesStore.updatePreferences(email, update)
          : await preferencesStore.getPreferences(email);

        return jsonResponse({
          preferences: prefs,
          ...(hasUpdates ? { updated: true } : {}),
        });
      } catch (err: unknown) {
        return errorResponse((err as Error).message);
      }
    }
  );
}
