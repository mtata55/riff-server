import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { Express } from 'express';
import { getDataDir } from '../store/spec-store.js';
import { upsertUser } from '../store/user-registry.js';
import { createUser, findUserByProvider } from '../store/user-store.js';
import { signSession, setSessionCookie } from './web-session.js';
import { logAudit } from './audit-log.js';
import { listAvailableProviders } from './federation.js';
import { isSelfSignupEnabled } from './signup-policy.js';

// The installer's Compose service has a private tmpfs. Only digests go there.
// A new approval supersedes the previous one. No bearer URL goes in logs.
async function approvalPath() {
  const dir = path.join(tmpdir(), 'riff-owner');
  await fs.mkdir(dir, {recursive:true, mode:0o700});
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw Error('Unsafe owner approval directory');
  }
  // Keep installations isolated even when run by one OS user outside Docker.
  return path.join(dir, digest(process.env.RIFF_BASE_URL! + '\n' + getDataDir()));
}
const ttl = 180_000;
function enabled() {
  return (process.env.RIFF_OWNER_SETUP === '1' || !!process.env.RIFF_OWNER_LINK)
    && !isSelfSignupEnabled() && !!process.env.RIFF_ADMIN_EMAIL
    && /^https:\/\/[a-z0-9.-]+$/.test(process.env.RIFF_BASE_URL ?? '');
}
export function ownerMode() {
  return enabled() && process.env.RIFF_OWNER_SETUP === '1' && !listAvailableProviders().length;
}

export async function reserveEmptyInstallation(dir: string) {
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    if (!item.isDirectory() || !['specs', 'users', 'dms', 'tokens', 'invites', 'oauth-clients'].includes(item.name)) return false;
    const entries = await fs.readdir(path.join(dir, item.name));
    // Startup housekeeping creates lock targets even on a brand new volume.
    if (entries.some(name => name !== '.lock' && !(item.name === 'tokens' && name === 'audit.log'))) return false;
  }
  // Persistent, exclusive creation serializes even concurrent processes.
  try {
    await fs.mkdir(path.join(dir, '.owner-enrolled'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function matchesApproval(secret: unknown, record: string, now: number) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) return false;
  const [timestamp, fingerprint] = record.trim().split(' ');
  const age = now - Number(timestamp);
  return age >= 0 && age < ttl && digest(secret) === fingerprint;
}

async function enrolledOwner() {
  const user = await findUserByProvider('bootstrap', 'owner');
  if (!user || user.email !== process.env.RIFF_ADMIN_EMAIL?.trim().toLowerCase()) return null;
  const marker = await fs.lstat(path.join(getDataDir(), '.owner-enrolled')).catch(() => null);
  return marker?.isDirectory() ? user : null;
}

// Called only by the SSH-side CLI inside the running container.
export async function issueOwnerLink(mode: string, fingerprint?: string) {
  if (!enabled() || !['enroll', 'login'].includes(mode)) throw Error('Owner sign-in unavailable');
  const user = await enrolledOwner();
  if (mode === 'login' ? !user : (!ownerMode() || user)) throw Error('Wrong owner sign-in mode');
  const secret = randomBytes(32).toString('hex');
  const hash = fingerprint ?? digest(secret);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid approval');
  const approval = await approvalPath();
  const id = user?.userId ?? '-';
  let notify = fingerprint ?? '-';
  if (!fingerprint) {
    // A manual replacement invalidates the original bearer link. Preserve
    // only the launcher's completion receipt for this pending sign-in.
    const prior = await fs.readFile(approval, 'utf8').catch(() => '');
    const [issued, , previousMode, previousId, receipt] = prior.split(' ');
    const age = Date.now() - Number(issued);
    if (age >= 0 && age < ttl && previousMode === mode && previousId === id &&
        receipt && /^[a-f0-9]{64}$/.test(receipt)) notify = receipt;
  }
  const tmp = approval + '.' + randomBytes(12).toString('hex');
  await fs.writeFile(tmp, [Date.now(), hash, mode, id, notify].join(' '), {flag:'wx',mode:0o600});
  await fs.rename(tmp, approval);
  if (!fingerprint) return process.env.RIFF_BASE_URL + '/setup/owner#' + secret;
}

export function registerOwnerSetup(app: Express) {
  if (!enabled()) return;
  let completed = '';
  let until = 0;
  // The launcher only learns whether its own handoff completed.
  app.post('/setup/owner/status', (req, res) => {
    res.set('Cache-Control','no-store').sendStatus(Date.now() < until && req.body?.digest === completed ? 204 : 202);
  });
  app.get('/setup/owner', (_req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy','no-referrer').set('Content-Security-Policy',
      "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'").send(`<!doctype html>
<title>Sign in to Riff</title>
<h1>Signing in to Riff…</h1><p id="result"></p>
<script>
const secret = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
async function signIn() {
  if (/^[a-f0-9]{64}$/.test(secret)) {
    const r = await fetch('/setup/owner', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({secret})}).catch(() => null);
    if (r?.ok) return location.replace('/');
  }
  document.querySelector('h1').textContent = 'Sign-in link unavailable';
  document.querySelector('#result').textContent = 'Request a fresh link from your server with sudo riff owner-login.';
}
signIn();
</script>`);
  });
  app.post('/setup/owner', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled() || req.get('Origin') !== process.env.RIFF_BASE_URL || !req.is('application/json')) {
      res.sendStatus(403); return;
    }
    const approval = await approvalPath();
    const record = await fs.readFile(approval, 'utf8').catch(() => '');
    if (!matchesApproval(req.body?.secret, record, Date.now())) { res.sendStatus(403); return; }
    // Claim by atomic rename. Recheck the actual bytes in case SSH replaced
    // the approval between the first read and the rename.
    const claimed = approval + '.' + randomBytes(12).toString('hex');
    if (!await fs.rename(approval, claimed).then(() => true, () => false)) { res.sendStatus(403); return; }
    const actual = await fs.readFile(claimed,'utf8');
    await fs.unlink(claimed);
    if (record !== actual || !matchesApproval(req.body.secret, actual, Date.now())) { res.sendStatus(403); return; }
    const [, hash, mode, id, receipt] = actual.split(' ');
    let user;
    if (mode === 'login') {
      user = await enrolledOwner();
      if (!user || user.userId !== id) { res.sendStatus(403); return; }
    } else {
      if (mode !== 'enroll' || !ownerMode() || !await reserveEmptyInstallation(getDataDir())) {
        res.sendStatus(403); return;
      }
      const email = process.env.RIFF_ADMIN_EMAIL!.trim().toLowerCase();
      user = await createUser({email, displayName:email.split('@')[0], provider:{type:'bootstrap', sub:'owner'}});
      await upsertUser(user.email, user.displayName);
    }
    await logAudit({event:'bootstrap_used', userId:user.userId, provider:'bootstrap', meta:{mode}});
    setSessionCookie(res, await signSession({userId:user.userId, email:user.email}), true);
    completed = receipt && receipt !== '-' ? receipt : hash;
    until = Date.now() + ttl;
    res.sendStatus(204);
  });
}
