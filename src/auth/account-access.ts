import { createHash, randomBytes } from 'node:crypto';
import { updateAccounts, type User } from '../store/user-store.js';
import { listUserDevices, revokeDevice } from '../store/token-store.js';
import { revokeUserInvites } from '../store/invite-store.js';
import { logAudit } from './audit-log.js';

export function enabled() {
  return process.env.RIFF_INVITE_PASSKEYS === '1' && !!ownerEmail()
    && /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(process.env.RIFF_BASE_URL ?? '');
}
export function ownerEmail() { return process.env.RIFF_ADMIN_EMAIL?.trim().toLowerCase(); }
export function owner(user: User) {
  return user.email === ownerEmail() || user.providers.some(p => p.type === 'bootstrap' && p.sub === 'owner');
}
export const digest = (secret:string) => createHash('sha256').update(secret).digest('hex');

function reset(user: User) {
  user.authVersion = (user.authVersion ?? 0) + 1;
  user.resetAt = Date.now();
  delete user.passkeys;
  delete user.recovery;
  delete user.webLink;
  delete user.allowLink;
}
async function revokeDevices(user: User) {
  for (const d of await listUserDevices(user.userId)) if (!d.revokedAt) await revokeDevice(d.deviceId);
}

// Only called by the SSH entry point. There is no HTTP or MCP management route.
export async function manageAccount(action:string, email:string, provider?:string) {
  if (!enabled()) throw Error('Invite passkeys are disabled');
  const secret = randomBytes(32).toString('base64url');
  const user = await updateAccounts(users => {
    const account = users.find(u => u.email === email.trim().toLowerCase());
    if (!account || account.stub || owner(account) || (account.disabledAt && action !== 'remove-user')) {
      throw Error('An active, non-owner account is required');
    }
    if (action === 'recover-user') {
      account.recovery = {hash:digest(secret), expires:Date.now()+900_000};
    } else if (action === 'remove-user') {
      reset(account);
      account.disabledAt = new Date().toISOString();
    } else if (action === 'approve-link' && account.vouchedByOwner && (provider === 'google' || provider === 'github')) {
      account.allowLink = provider + ':' + account.email;
    } else throw Error('Invalid operator action');
    return account;
  });
  if (action === 'remove-user') {
    await revokeDevices(user);
    await revokeUserInvites(user.email);
  }
  await logAudit({event:action === 'remove-user' ? 'user_removed' : action === 'recover-user' ? 'recovery_issued' : 'provider_approved',userId:user.userId,provider});
  if (action === 'recover-user') return process.env.RIFF_BASE_URL + '/access/recover#' + secret;
  return 'Done';
}

export async function redeemRecovery(secret:string) {
  const hash = digest(secret);
  const user = await updateAccounts(users => {
    const u = users.find(a => a.recovery?.hash === hash);
    if (!u || !u.recovery || u.recovery.expires <= Date.now() || owner(u) || u.disabledAt) throw Error('Invalid recovery');
    reset(u);
    return u;
  });
  await revokeDevices(user);
  await logAudit({event:'recovery_used',userId:user.userId});
  return user;
}
