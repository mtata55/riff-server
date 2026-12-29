import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { getDataDir } from './spec-store.js';
import { withSpecLock } from '../utils/file-lock.js';
import { upsertUser } from './user-registry.js';
import type { MagicInvite, OnboardingContext } from '../models/types.js';

const INVITE_EXPIRY_HOURS = 48;
const CLEANUP_AGE_DAYS = 7;

function getInvitesDir(): string {
  return path.join(getDataDir(), 'invites');
}

function getInvitesPath(): string {
  return path.join(getInvitesDir(), 'invites.json');
}

async function readInvites(): Promise<MagicInvite[]> {
  try {
    const data = await fs.readFile(getInvitesPath(), 'utf-8');
    return JSON.parse(data) as MagicInvite[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return [];
  }
}

async function writeInvites(invites: MagicInvite[]): Promise<void> {
  await fs.mkdir(getInvitesDir(), { recursive: true });
  const tmp = getInvitesPath() + '.' + randomBytes(12).toString('hex');
  await fs.writeFile(tmp, JSON.stringify(invites, null, 2), {mode:0o600});
  await fs.rename(tmp,getInvitesPath());
}

function isExpired(invite: MagicInvite): boolean {
  return new Date(invite.expiresAt).getTime() < Date.now();
}

export async function createInvite(
  email: string,
  invitedBy: string,
  inviterName: string,
  onboardingContext?: OnboardingContext | null,
  specId?: string,
  passkeyInvite = false,
): Promise<MagicInvite> {
  const canonical = email.toLowerCase().trim();
  return withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();

    // Return existing non-expired unclaimed invite (idempotent)
    const existing = invites.find(
      i => i.specId === specId && i.email === canonical && !i.claimedAt && !isExpired(i)
        && !!i.passkeyInvite === passkeyInvite && (!passkeyInvite || i.invitedBy === invitedBy.toLowerCase().trim()),
    );
    if (existing) return existing;

    const now = new Date();
    const invite: MagicInvite = {
      ...(specId && { specId }),
      ...(passkeyInvite && {passkeyInvite:true}),
      token: `mtk_${randomBytes(32).toString('base64url')}`,
      email: canonical,
      invitedBy: invitedBy.toLowerCase().trim(),
      inviterName,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + INVITE_EXPIRY_HOURS * 60 * 60 * 1000).toISOString(),
      emailVerified: false,
      claimedAt: null,
      ...(onboardingContext && { onboardingContext }),
    };

    invites.push(invite);
    await writeInvites(invites);
    return invite;
  });
}

export async function updateNudgeState(
  email: string,
  update: Partial<{ noReplyNudgeSentAt: string; followUpNudgeSentAt: string; suppressed: boolean }>,
): Promise<void> {
  const canonical = email.toLowerCase().trim();
  await withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();
    const invite = invites.find(i => !i.specId && i.email === canonical && !i.claimedAt && !isExpired(i));
    if (!invite) return;
    invite.nudgeState = { ...invite.nudgeState, ...update };
    await writeInvites(invites);
  });
}

export async function getPendingInvitesForSender(senderEmail: string): Promise<MagicInvite[]> {
  const canonical = senderEmail.toLowerCase().trim();
  const invites = await readInvites();
  return invites.filter(i => !i.specId && i.invitedBy === canonical && !i.claimedAt && !isExpired(i));
}

export async function getInvitesNeedingNudge(senderEmail: string): Promise<MagicInvite[]> {
  const pending = await getPendingInvitesForSender(senderEmail);
  const now = Date.now();
  const FORTY_EIGHT_HOURS = 48 * 60 * 60 * 1000;
  return pending.filter(i => {
    if (i.nudgeState?.suppressed) return false;
    const age = now - new Date(i.createdAt).getTime();
    // Only nudge if invite is at least 48h old and no nudge sent yet
    if (age >= FORTY_EIGHT_HOURS && !i.nudgeState?.noReplyNudgeSentAt) return true;
    return false;
  });
}

export async function verifyInvite(token: string): Promise<MagicInvite | null> {
  return withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();
    const invite = invites.find(i => i.token === token);
    if (!invite || invite.passkeyInvite) return null;

    if (!invite.emailVerified) {
      invite.emailVerified = true;
      await writeInvites(invites);
    }
    return invite;
  });
}

/**
 * Phase 2 of the auth rework removed the legacy `claimInvite` function which
 * minted an `sck_` API key on claim. Invites are now claimed via the OAuth
 * federation callback in `src/auth/oauth-routes.ts`, which calls
 * `markInviteClaimed` (below) after verifying that the federated primary
 * email exactly matches the invited address.
 */

/**
 * Mark an invite as claimed. Used by the OAuth federation callback after the
 * invitee's federated primary email is verified to exactly match the invited
 * address (the karpathy fix). Does NOT mint any credentials — that's the
 * device-flow's job.
 */
export async function markInviteClaimed(token: string, once = false): Promise<MagicInvite | null> {
  return withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();
    const invite = invites.find(i => i.token === token);
    if (!invite || invite.passkeyInvite) return null;
    if (isExpired(invite)) throw new Error('Invite expired');
    if (invite.claimedAt) return once ? null : invite;
    invite.claimedAt = new Date().toISOString();
    await writeInvites(invites);
    return invite;
  });
}

export async function findPendingInvite(email: string): Promise<MagicInvite | null> {
  const canonical = email.toLowerCase().trim();
  const invites = await readInvites();
  return invites.find(i => !i.specId && i.email === canonical && !i.claimedAt && !isExpired(i)) || null;
}

export async function getInviteByToken(token: string): Promise<MagicInvite | null> {
  const invites = await readInvites();
  return invites.find(i => i.token === token && !i.passkeyInvite) || null;
}

export async function cleanExpiredInvites(): Promise<number> {
  return withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();
    const cutoff = Date.now() - CLEANUP_AGE_DAYS * 24 * 60 * 60 * 1000;
    const kept = invites.filter(i => new Date(i.createdAt).getTime() > cutoff);
    const removed = invites.length - kept.length;
    if (removed > 0) {
      await writeInvites(kept);
    }
    return removed;
  });
}

export async function revokeSpecInvite(specId: string, email: string): Promise<void> {
  await withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();
    await writeInvites(invites.filter(i => i.specId !== specId || i.email !== email || i.claimedAt));
  });
}

export function invitePath(invite:MagicInvite) {
  if (!invite.passkeyInvite) return '/invite/' + invite.token;
  return '/access/invite/' + createHash('sha256').update(invite.token).digest('hex') + '#' + invite.token;
}

export async function previewInvitation(hash:string) {
  return (await readInvites()).find(i=>i.passkeyInvite && !i.claimedAt && !isExpired(i) &&
    createHash('sha256').update(i.token).digest('hex') === hash);
}

// Use the same cross-process lock as revoke. The account store separately
// enforces unique email, even against a simultaneous federation callback.
export async function joinInvitation<T>(token:string, join:(i:MagicInvite)=>Promise<T>, allowCommittedRetry = false) {
  return withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();
    const invite = invites.find(i=>i.passkeyInvite && i.token === token);
    if (!invite || (invite.claimedAt && !allowCommittedRetry) || !(Date.parse(invite.expiresAt) > Date.now())) throw Error('Invalid invite');
    const result = await join(invite);
    if (invite.claimedAt) return result;
    invite.claimedAt = new Date().toISOString();
    await writeInvites(invites);
    return result;
  });
}

export async function revokeUserInvites(email:string) {
  await withSpecLock(getInvitesDir(), async () => {
    const invites = await readInvites();
    await writeInvites(invites.filter(i=>i.claimedAt || (i.email !== email && i.invitedBy !== email)));
  });
}
