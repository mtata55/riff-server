import { describe, it, expect, beforeAll } from 'vitest';
import { ensureDataDir } from '../../src/store/spec-store.js';
import {
  createInvite,
  verifyInvite,
  markInviteClaimed,
  findPendingInvite,
  getInviteByToken,
  cleanExpiredInvites,
} from '../../src/store/invite-store.js';
import fs from 'node:fs/promises';
import path from 'node:path';

function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@test.com`;
}

describe('invite-store', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('creates invite with valid token and fields', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');

    expect(invite.token).toMatch(/^mtk_/);
    expect(invite.token.length).toBeGreaterThan(40); // mtk_ + 32 bytes base64url
    expect(invite.email).toBe(e.toLowerCase());
    expect(invite.invitedBy).toBe('alice@test.com');
    expect(invite.inviterName).toBe('Alice');
    expect(invite.emailVerified).toBe(false);
    expect(invite.claimedAt).toBeNull();

    // 48h expiry
    const created = new Date(invite.createdAt).getTime();
    const expires = new Date(invite.expiresAt).getTime();
    expect(expires - created).toBe(48 * 60 * 60 * 1000);
  });

  it('returns existing invite for same email (idempotent)', async () => {
    const e = email('bob');
    const first = await createInvite(e, 'alice@test.com', 'Alice');
    const second = await createInvite(e, 'charlie@test.com', 'Charlie');

    expect(second.token).toBe(first.token);
  });

  it('creates fresh invite after previous expired', async () => {
    const e = email('bob');
    const first = await createInvite(e, 'alice@test.com', 'Alice');

    // Manually expire it
    const dataDir = process.env.SPEC_COLLAB_DATA_DIR!;
    const invitesPath = path.join(dataDir, 'invites', 'invites.json');
    const data = JSON.parse(await fs.readFile(invitesPath, 'utf-8'));
    const inv = data.find((i: any) => i.token === first.token);
    inv.expiresAt = new Date(Date.now() - 1000).toISOString();
    await fs.writeFile(invitesPath, JSON.stringify(data, null, 2));

    const fresh = await createInvite(e, 'alice@test.com', 'Alice');
    expect(fresh.token).not.toBe(first.token);
  });

  it('verifyInvite sets emailVerified', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');

    const verified = await verifyInvite(invite.token);
    expect(verified).not.toBeNull();
    expect(verified!.emailVerified).toBe(true);
  });

  it('verifyInvite returns null for bad token', async () => {
    const result = await verifyInvite('mtk_bogus');
    expect(result).toBeNull();
  });

  it('markInviteClaimed sets claimedAt and returns the invite', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');

    const claimed = await markInviteClaimed(invite.token);
    expect(claimed).not.toBeNull();
    expect(claimed!.claimedAt).not.toBeNull();
    expect(claimed!.email).toBe(e.toLowerCase());

    // Reading it back shows the claimedAt persisted
    const reread = await getInviteByToken(invite.token);
    expect(reread!.claimedAt).not.toBeNull();
  });

  it('markInviteClaimed succeeds without emailVerified (not gated)', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');
    const result = await markInviteClaimed(invite.token);
    expect(result).not.toBeNull();
  });

  it('markInviteClaimed throws on expired token', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');

    const dataDir = process.env.SPEC_COLLAB_DATA_DIR!;
    const invitesPath = path.join(dataDir, 'invites', 'invites.json');
    const data = JSON.parse(await fs.readFile(invitesPath, 'utf-8'));
    const inv = data.find((i: any) => i.token === invite.token);
    inv.expiresAt = new Date(Date.now() - 1000).toISOString();
    await fs.writeFile(invitesPath, JSON.stringify(data, null, 2));

    await expect(markInviteClaimed(invite.token)).rejects.toThrow('Invite expired');
  });

  it('markInviteClaimed is idempotent on already-claimed', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');
    const first = await markInviteClaimed(invite.token);
    const second = await markInviteClaimed(invite.token);
    // Both calls return the invite; second is a no-op (does not throw).
    expect(first!.claimedAt).toBe(second!.claimedAt);
  });

  it('findPendingInvite finds unclaimed non-expired', async () => {
    const e = email('bob');
    await createInvite(e, 'alice@test.com', 'Alice');

    const found = await findPendingInvite(e);
    expect(found).not.toBeNull();
    expect(found!.email).toBe(e.toLowerCase());
  });

  it('findPendingInvite skips expired', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');

    // Expire it
    const dataDir = process.env.SPEC_COLLAB_DATA_DIR!;
    const invitesPath = path.join(dataDir, 'invites', 'invites.json');
    const data = JSON.parse(await fs.readFile(invitesPath, 'utf-8'));
    const inv = data.find((i: any) => i.token === invite.token);
    inv.expiresAt = new Date(Date.now() - 1000).toISOString();
    await fs.writeFile(invitesPath, JSON.stringify(data, null, 2));

    expect(await findPendingInvite(e)).toBeNull();
  });

  it('findPendingInvite skips claimed', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');
    await markInviteClaimed(invite.token);

    expect(await findPendingInvite(e)).toBeNull();
  });

  it('cleanExpiredInvites removes old invites', async () => {
    const e = email('bob');
    const invite = await createInvite(e, 'alice@test.com', 'Alice');

    // Set createdAt to 8 days ago
    const dataDir = process.env.SPEC_COLLAB_DATA_DIR!;
    const invitesPath = path.join(dataDir, 'invites', 'invites.json');
    const data = JSON.parse(await fs.readFile(invitesPath, 'utf-8'));
    const inv = data.find((i: any) => i.token === invite.token);
    inv.createdAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    await fs.writeFile(invitesPath, JSON.stringify(data, null, 2));

    const removed = await cleanExpiredInvites();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await getInviteByToken(invite.token)).toBeNull();
  });
});
