import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { matchesApproval, ownerMode, reserveEmptyInstallation } from '../../src/auth/owner-setup.js';
import { inviteParticipant } from '../../src/core/spec-lifecycle.js';
import { createTestSpec } from '../helpers.js';

afterEach(() => vi.unstubAllEnvs());
describe('owner sign-in', () => {
  it('requires explicit HTTPS setup without public signup or federation', () => {
    vi.stubEnv('RIFF_OWNER_SETUP','1').stubEnv('RIFF_ADMIN_EMAIL','owner@example.com')
      .stubEnv('RIFF_BASE_URL','https://riff.example.com').stubEnv('RIFF_SELF_SIGNUP','false')
      .stubEnv('GOOGLE_CLIENT_ID','').stubEnv('GITHUB_CLIENT_ID','');
    expect(ownerMode()).toBe(true);
    vi.stubEnv('RIFF_SELF_SIGNUP','true');
    expect(ownerMode()).toBe(false);
    vi.stubEnv('RIFF_SELF_SIGNUP','false').stubEnv('GITHUB_CLIENT_ID','client').stubEnv('GITHUB_CLIENT_SECRET','test');
    expect(ownerMode()).toBe(false);
  });
  it('accepts only the matching browser during the approval window', () => {
    const secret = randomBytes(32).toString('hex');
    const fp = createHash('sha256').update(secret).digest('hex');
    const record = '1000 ' + fp;
    expect(matchesApproval(secret, record, 1000)).toBe(true);
    expect(matchesApproval(secret, record, 181000)).toBe(false);
    expect(matchesApproval(secret, record, 999)).toBe(false);
    expect(matchesApproval(fp, record, 1001)).toBe(false);
    expect(matchesApproval('b'.repeat(64), record, 1001)).toBe(false);
  });
  it('only one enrollment wins and retries stay closed', async () => {
    const dir = await fs.mkdtemp(path.join(process.env.RIFF_DATA_DIR!, 'new-'));
    await fs.mkdir(path.join(dir,'users'));
    const results = await Promise.all([reserveEmptyInstallation(dir), reserveEmptyInstallation(dir)]);
    expect(results.sort()).toEqual([false,true]);
    expect(await reserveEmptyInstallation(dir)).toBe(false);
  });
  it.each(['users','dms','specs','invites','groups','tokens'])('rejects existing %s data', async name => {
    const dir = await fs.mkdtemp(path.join(process.env.RIFF_DATA_DIR!, 'old-'));
    await fs.mkdir(path.join(dir,name));
    await fs.writeFile(path.join(dir,name,'record'),'{}');
    expect(await reserveEmptyInstallation(dir)).toBe(false);
  });
});
it('reports no email for new and repeated invitations without Resend', async () => {
  const {specId} = await createTestSpec({email:'owner@example.com'});
  const args = {specId, invitedBy:'alice', participantName:'test', email:'test@example.com'};
  expect((await inviteParticipant(args)).emailSent).toBe(false);
  expect(await inviteParticipant(args)).toMatchObject({alreadyJoined:true,emailSent:false});
});
