import type { SpecMeta, Participant } from '../models/types.js';
import { generateSpecId } from '../utils/id.js';
import { withSpecLock } from '../utils/file-lock.js';
import * as specStore from '../store/spec-store.js';
import * as versionStore from '../store/version-store.js';
import * as changelogStore from '../store/changelog-store.js';
import { eventBus } from '../sse/event-bus.js';
import { enabled, ownerEmail } from '../auth/account-access.js';
import { findUserByEmail } from '../store/user-store.js';
import { createInvite, invitePath } from '../store/invite-store.js';
import { listAvailableProviders } from '../auth/federation.js';
import { sendInviteEmail } from '../notifications/email.js';

export async function createSpec(params: {
  title: string;
  description: string;
  participantName: string;
  email?: string;
  sourceGroupId?: string;
}): Promise<{ specId: string; meta: SpecMeta }> {
  const specId = generateSpecId(params.title);
  const now = new Date().toISOString();

  await specStore.createSpecDir(specId);

  const creatorEmail = params.email ?? null;
  const meta: SpecMeta = {
    specId,
    title: params.title,
    description: params.description,
    status: 'drafting',
    currentVersion: 0,
    participants: [
      {
        name: params.participantName,
        email: creatorEmail,
        joinedAt: now,
        lastActiveAt: now,
      },
    ],
    createdAt: now,
    updatedAt: now,
    createdBy: params.participantName,
    createdByEmail: creatorEmail,
    finalizedAt: null,
    finalizedBy: null,
    maxVersions: 200,
  };

  await specStore.writeMeta(specId, meta);
  await specStore.writeContent(specId, '');

  if (params.email) {
    await specStore.writeEmails(specId, { [params.participantName]: params.email });
  }

  const summary = params.sourceGroupId
    ? `${params.participantName} created spec "${params.title}" from group ${params.sourceGroupId}`
    : `${params.participantName} created spec "${params.title}"`;

  await changelogStore.appendEvent(specId, {
    timestamp: now,
    type: 'spec_created',
    participant: params.participantName,
    summary,
  });

  eventBus.emit(specId, {
    type: 'spec_created',
    data: { specId, title: params.title, participant: params.participantName },
  });

  return { specId, meta };
}

export async function uploadSpec(params: {
  specId: string;
  participantName: string;
  content: string;
  message?: string;
  sentVia?: string;
  expectedVersion?: number;
}): Promise<{ version: number }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    await checkStorageLimit();
    const meta = await specStore.readMeta(params.specId);

    if (meta.status === 'finalized') {
      throw new Error('Cannot upload to a finalized spec');
    }

    if (meta.currentVersion >= meta.maxVersions) {
      throw new Error(`Version limit reached (${meta.maxVersions}). Finalize the spec or increase the limit.`);
    }

    // Concurrency control (security audit finding #8 + NEW-4 round-3 follow-up).
    // Originally we let v0→v1 first uploads slip through without
    // expectedVersion for "backward compat." That left a race window: a
    // direct REST attacker could win the first upload on a freshly-created
    // spec by skipping the OCC check. Now expectedVersion is required at
    // every upload, including v0→v1 (callers pass 0 for the initial upload).
    if (params.expectedVersion === undefined) {
      throw new Error(
        `expectedVersion required (current: v${meta.currentVersion}). ` +
        'Pass 0 for the first upload or the version returned by your last get_spec/upload_spec.',
      );
    }
    if (params.expectedVersion !== meta.currentVersion) {
      throw new Error(
        `Version conflict: expected v${params.expectedVersion} but current is v${meta.currentVersion}. ` +
        'Re-read the spec and retry with the latest version.',
      );
    }

    const newVersion = meta.currentVersion + 1;
    const now = new Date().toISOString();
    const message = params.message || 'Initial upload';

    await specStore.writeContent(params.specId, params.content);

    await versionStore.saveVersion(params.specId, {
      version: newVersion,
      createdAt: now,
      createdBy: params.participantName,
      message,
      content: params.content,
      ...(params.sentVia && { sentVia: params.sentVia }),
    });

    meta.currentVersion = newVersion;
    updateParticipantActivity(meta, params.participantName, now);
    await specStore.writeMeta(params.specId, meta);

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'spec_uploaded',
      participant: params.participantName,
      version: newVersion,
      summary: `${params.participantName} uploaded ${newVersion === 1 ? 'initial draft' : `v${newVersion}`}`,
      ...(params.sentVia && { sentVia: params.sentVia }),
    });

    eventBus.emit(params.specId, {
      type: 'spec_updated',
      data: { version: newVersion, participant: params.participantName, message },
    });

    return { version: newVersion };
  });
}

export async function joinSpec(params: {
  specId: string;
  participantName: string;
  email?: string;
}): Promise<{ meta: SpecMeta; hasEmail: boolean }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const meta = await specStore.readMeta(params.specId);
    const now = new Date().toISOString();

    const existing = meta.participants.find(p => p.name === params.participantName);
    if (existing) {
      existing.lastActiveAt = now;
      // Backfill email on the existing participant if we now have it. This
      // lets a spec that was created before access-control migration pick up
      // the email when the same person re-enters via a route that carries auth.
      if (!existing.email && params.email) {
        existing.email = params.email;
      }
    } else {
      meta.participants.push({
        name: params.participantName,
        email: params.email ?? null,
        joinedAt: now,
        lastActiveAt: now,
      });

      await changelogStore.appendEvent(params.specId, {
        timestamp: now,
        type: 'participant_joined',
        participant: params.participantName,
        summary: `${params.participantName} joined the spec`,
      });

      eventBus.emit(params.specId, {
        type: 'participant_joined',
        data: { participant: params.participantName },
      });
    }

    if (params.email) {
      const emails = await specStore.readEmails(params.specId);
      emails[params.participantName] = params.email;
      await specStore.writeEmails(params.specId, emails);
    }

    await specStore.writeMeta(params.specId, meta);

    const emails = await specStore.readEmails(params.specId);
    const hasEmail = !!emails[params.participantName];
    return { meta, hasEmail };
  });
}

export async function listAllSpecs(params: {
  email?: string;
}): Promise<{ specs: SpecMeta[] }> {
  const specIds = await specStore.listSpecs();
  const specs: SpecMeta[] = [];

  for (const specId of specIds) {
    try {
      const meta = await specStore.readMeta(specId);
      if (params.email) {
        // Match against participant emails on the meta record. readMeta
        // backfills these from emails.json on first read, so this works
        // for both migrated and fresh specs.
        const userEmail = params.email.toLowerCase();
        const isParticipant = meta.participants.some(
          p => p.email !== null && p.email.toLowerCase() === userEmail,
        );
        if (meta.demo || isParticipant) {
          specs.push(meta);
        }
      } else {
        // No identity → only demo specs are visible.
        if (meta.demo) specs.push(meta);
      }
    } catch {
      // Skip specs with invalid meta
    }
  }

  specs.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return { specs };
}

export async function getSpec(params: {
  specId: string;
}): Promise<{
  meta: SpecMeta;
  content: string;
  discussions: { id: string; topic: string; heading: string | null; status: string; replyCount: number; openedBy: string }[];
}> {
  const meta = await specStore.readMeta(params.specId);
  const content = await specStore.readContent(params.specId);
  const discussionsData = await specStore.readDiscussions(params.specId);

  const discussions = discussionsData.discussions.map(d => ({
    id: d.id,
    topic: d.topic,
    heading: d.heading,
    status: d.status,
    replyCount: d.replies.length,
    openedBy: d.openedBy,
  }));

  return { meta, content, discussions };
}

type Invitation = {
  participant: Participant;
  alreadyJoined?: boolean;
  inviteUrl?: string;
  cliJoin?: {version:number; message:string};
  expiresAt?: string;
  signInConfigured?: boolean;
  requiresExistingAccount?: boolean;
};

export class RemovedInvitee extends Error {
  constructor() { super('This account was removed from the server and cannot be invited again.'); }
}

async function inviteeAccount(email:string) {
  const account = await findUserByEmail(email);
  if (account?.disabledAt) throw new RemovedInvitee();
  return account;
}

export async function signInLink(meta: SpecMeta, email: string, inviter: string, actor?:string):Promise<Partial<Invitation>> {
  if (!meta.createdByEmail) return {};
  const base = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
  const passkeys = enabled();
  if (passkeys && (!actor || actor.toLowerCase() !== meta.createdByEmail.toLowerCase())) throw Error('Creator required');
  const account = passkeys ? await inviteeAccount(email) : null;
  const invite = await createInvite(email, meta.createdByEmail, inviter, null, meta.specId, passkeys);
  const canCreate = passkeys && invite.invitedBy === ownerEmail() && invite.email !== ownerEmail();
  return {
    inviteUrl: new URL(invitePath(invite), base).href,
    ...(passkeys && (canCreate || account) && process.env.RIFF_CLI_JOIN_ADVERTISE === '1' && {
      cliJoin:{version:1,message:"Please review my Riff spec. Run npx -y getriff@latest join '<link>' and check the server and email. You can also open the link in your browser. Keep it private."},
    }),
    expiresAt: invite.expiresAt,
    signInConfigured: passkeys || listAvailableProviders().length > 0,
    ...(passkeys && {requiresExistingAccount:!canCreate || !!account}),
  };
}

export async function inviteParticipant(params: {
  specId: string;
  invitedBy: string;
  actor?: string;
  participantName: string;
  email: string;
  skipEmail?: boolean;
}): Promise<Invitation & {emailSent: boolean}> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const meta = await specStore.readMeta(params.specId);

    if (meta.status === 'finalized') {
      throw new Error('Cannot invite participants to a finalized spec');
    }

    const now = new Date().toISOString();
    const existing = meta.participants.find(p => p.name === params.participantName);

    if (existing?.email && existing.email.trim().toLowerCase() !== params.email.trim().toLowerCase()) {
      throw new Error('This participant name is already associated with another address');
    }
    const link = await signInLink(meta, params.email, params.invitedBy, params.actor);

    const emails = await specStore.readEmails(params.specId);
    emails[params.participantName] = params.email;
    await specStore.writeEmails(params.specId, emails);

    if (existing) {
      // Backfill email on the existing record if missing — lets a legacy
      // spec pick up the invitee's email via a re-invite.
      if (!existing.email) {
        existing.email = params.email;
        await specStore.writeMeta(params.specId, meta);
      }
      let emailSent = false;
      if (!params.skipEmail) {
        const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
        emailSent = await sendInviteEmail({
          specId: params.specId,
          specTitle: meta.title,
          invitedBy: params.invitedBy,
          recipients: [{ name: params.participantName, email: params.email }],
          baseUrl,
        });
      }
      return { participant: existing, alreadyJoined: true, emailSent, ...link };
    }

    const participant: Participant = {
      name: params.participantName,
      email: params.email,
      joinedAt: now,
      lastActiveAt: now,
    };
    meta.participants.push(participant);
    meta.updatedAt = now;
    await specStore.writeMeta(params.specId, meta);

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'participant_invited',
      participant: params.invitedBy,
      summary: `${params.invitedBy} invited ${params.participantName}`,
    });

    eventBus.emit(params.specId, {
      type: 'participant_invited',
      data: { participant, invitedBy: params.invitedBy },
    });

    let emailSent = false;
    if (!params.skipEmail) {
      const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
      emailSent = await sendInviteEmail({
        specId: params.specId,
        specTitle: meta.title,
        invitedBy: params.invitedBy,
        recipients: [{ name: params.participantName, email: params.email }],
        baseUrl,
      });
    }

    return { participant, emailSent, ...link };
  });
}

export async function inviteParticipants(params: {
  specId: string;
  invitedBy: string;
  actor?: string;
  participants: Array<{ name: string; email: string }>;
}): Promise<{ results: Invitation[]; emailSent: boolean }> {
  // Reject a batch containing a removed teammate before adding anyone.
  if (enabled()) for (const p of params.participants) await inviteeAccount(p.email);
  const results: Invitation[] = [];

  for (const p of params.participants) {
    const result = await inviteParticipant({
      specId: params.specId,
      invitedBy: params.invitedBy,
      actor: params.actor,
      participantName: p.name,
      email: p.email,
      skipEmail: true,
    });
    const {emailSent: _skipped, ...invitation} = result;
    results.push(invitation);
  }

  const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
  const meta = await specStore.readMeta(params.specId);
  const emailSent = await sendInviteEmail({
    specId: params.specId,
    specTitle: meta.title,
    invitedBy: params.invitedBy,
    recipients: params.participants.map(p => ({ name: p.name, email: p.email })),
    baseUrl,
  });

  return { results, emailSent };
}

function updateParticipantActivity(meta: SpecMeta, participantName: string, now: string): void {
  const participant = meta.participants.find(p => p.name === participantName);
  if (participant) {
    participant.lastActiveAt = now;
  }
}

async function checkStorageLimit(): Promise<void> {
  const maxStorageMB = parseInt(process.env.RIFF_MAX_STORAGE || process.env.SPEC_COLLAB_MAX_STORAGE || '500');
  const maxStorageBytes = maxStorageMB * 1024 * 1024;
  const currentSize = await specStore.getDataDirSize();
  if (currentSize >= maxStorageBytes) {
    throw new Error('Storage limit reached. Archive or delete old specs.');
  }
}
