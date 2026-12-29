import { randomBytes, randomUUID } from 'node:crypto';
import type { Express, Request } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import type { MagicInvite } from '../models/types.js';
import { joinInvitation, previewInvitation } from '../store/invite-store.js';
import { assertUnusedRefreshHash, finishJoinDevice, isDeviceActive } from '../store/token-store.js';
import { createUser, findUserByEmail, updateAccounts, type User } from '../store/user-store.js';
import { upsertUser } from '../store/user-registry.js';
import { digest, enabled, owner, ownerEmail } from './account-access.js';
import { logAudit } from './audit-log.js';
import { target } from './join.js';
import { ACCESS_TOKEN_TTL, signAccessToken } from './jwt.js';
import { cliAttemptLimiter, passkeyLimiter } from './rate-limit.js';
import { DEFAULT_CLI_SCOPES } from './scopes.js';
import { readSessionFromRequest, setSessionCookie, signSession } from './web-session.js';

function requireValid(ok:unknown): asserts ok {
  if (!ok) throw Error('Unavailable');
}

async function bearer(req:Request) {
  const token = req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  const identity = token && await authenticateToken(token);
  requireValid(identity);
  return identity;
}

async function inspect(invite:MagicInvite) {
  const {meta, participant, account} = await target(invite);
  const inviter = await findUserByEmail(invite.invitedBy);
  requireValid(inviter && !inviter.disabledAt && !inviter.stub);
  const fields = {specId:invite.specId!, title:meta.title, email:invite.email,
    inviter:invite.inviterName, invitedBy:invite.invitedBy, expiresAt:invite.expiresAt};
  return {account, participant, fields, revision:digest(JSON.stringify(fields))};
}

async function claim(req:Request) {
  const {secret,refreshToken,revision} = req.body ?? {};
  requireValid(typeof secret === 'string' && /^mtk_[\w-]{43}$/.test(secret));
  const hash = digest(secret);
  const existing = req.headers.authorization !== undefined;
  if (existing) requireValid(refreshToken === undefined);
  else {
    requireValid(typeof refreshToken === 'string' && /^rrt_[A-Za-z0-9_-]{43}$/.test(refreshToken));
    const bytes = Buffer.from(refreshToken.slice(4),'base64url');
    requireValid(bytes.length === 32 && 'rrt_' + bytes.toString('base64url') === refreshToken);
  }

  return joinInvitation(secret, async invite => {
    const {account,participant,fields,revision:current} = await inspect(invite);
    // A title edit after the account commit must not strand a lost reply.
    // The exact retry is still bound to the original invite and device below.
    requireValid(current === revision || account?.cliJoin?.inviteDigest === hash);
    const specId = fields.specId;
    if (existing) {
      const auth = await bearer(req);
      requireValid(account && account.userId === auth.userId && account.cliJoin?.inviteDigest !== hash);
      await logAudit({event:'invite_joined',userId:account.userId,meta:{created:false}});
      return {specId, created:false};
    }

    requireValid(invite.invitedBy === ownerEmail() && invite.email !== ownerEmail());
    const initialTokenHash = digest(refreshToken);
    if (!account) {
      requireValid(!invite.claimedAt);
      await assertUnusedRefreshHash(initialTokenHash);
      await createUser({email:invite.email,displayName:participant.name,vouchedByOwner:true,
        cliJoin:{inviteDigest:hash,initialTokenHash,deviceId:'dev_'+randomUUID(),authVersion:0}});
    }
    // The strict account insert commits the binding. Hold the account lock
    // through device installation to serialize completion with SSH resets.
    const result = await updateAccounts(async users => {
      const user = users.find(u => u.email === invite.email);
      const binding = user?.cliJoin;
      requireValid(user && !user.disabledAt && !owner(user) && binding &&
        binding.inviteDigest === hash && binding.initialTokenHash === initialTokenHash &&
        binding.authVersion === (user.authVersion ?? 0));
      const deviceId = binding.deviceId;
      const scopes = DEFAULT_CLI_SCOPES;
      const accessToken = await finishJoinDevice({deviceId, userId:user.userId, scopes,
        createdAt:user.createdAt, completed:!!binding.completedAt, refreshTokenHash:initialTokenHash},
        device => signAccessToken({sub:user.userId,email:user.email,scopes:device.scopes,deviceId}));
      const retry = !!binding.completedAt;
      binding.completedAt ??= new Date().toISOString();
      return {retry, name:user.displayName, userId:user.userId, deviceId, accessToken, scopes};
    });
    const {retry,name,...credentials} = result;
    await upsertUser(invite.email,name);
    await logAudit({event:retry ? 'cli_join_retry' : 'invite_joined',userId:result.userId,deviceId:result.deviceId});
    return {...credentials,created:true,specId,expiresIn:ACCESS_TOKEN_TTL};
  }, !existing);
}

function canEnroll(user?:User): asserts user is User {
  requireValid(user && user.cliJoin && !owner(user) && !user.disabledAt && !user.stub &&
    !user.passkeys?.length && !user.providers.length && (user.authVersion ?? 0) === user.cliJoin.authVersion);
}

export function registerCliJoin(app:Express) {
  app.use(['/cli/join','/cli/web-link'], passkeyLimiter, (req,res,next) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    if (!enabled()) return void res.sendStatus(404);
    if (req.headers.origin !== undefined || req.headers.cookie !== undefined ||
        (req.method !== 'GET' && !req.is('application/json'))) return void res.sendStatus(403);
    next();
  });

  app.get('/cli/join/:hash',cliAttemptLimiter,async(req,res)=>{
    try {
      requireValid(typeof req.params.hash === 'string' && /^[a-f0-9]{64}$/.test(req.params.hash));
      const invite = await previewInvitation(req.params.hash);
      requireValid(invite);
      const {fields,account,revision} = await inspect(invite);
      requireValid(account?.cliJoin?.inviteDigest !== req.params.hash);
      requireValid(account || invite.invitedBy === ownerEmail());
      res.json({...fields,revision,requiresExistingAccount:!!account || invite.email === ownerEmail()});
    } catch { res.sendStatus(410); }
  });
  app.post('/cli/join',cliAttemptLimiter,async(req,res)=>{
    try { res.json(await claim(req)); } catch { res.sendStatus(403); }
  });

  app.post('/cli/web-link',cliAttemptLimiter,async(req,res)=>{
    try {
      const {userId,deviceId} = await bearer(req);
      const secret = randomBytes(32).toString('base64url');
      await updateAccounts(async users=>{
        const user = users.find(u=>u.userId === userId);
        canEnroll(user);
        requireValid(user.cliJoin?.deviceId === deviceId && await isDeviceActive(deviceId,user.authVersion));
        user.webLink = {digest:digest(secret),deviceId,authVersion:user.authVersion ?? 0,expiresAt:Date.now()+60_000};
      });
      await logAudit({event:'cli_web_issued',userId,deviceId});
      res.json({url:process.env.RIFF_BASE_URL+'/access/cli#'+secret});
    } catch { res.sendStatus(403); }
  });

  // Both browser routes inherit the /access origin, JSON and rate checks.
  app.get('/access/cli',(_req,res)=>{
    res.set('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'")
      .send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Open Riff</title><link rel="stylesheet" href="/passkey.css"><main>
<h1>Open Riff on ${process.env.RIFF_BASE_URL}</h1>
<p>Continue only if you just requested this sign-in from your terminal.</p>
<button id="recover">Sign in and save a passkey</button><p id="message" role="status"></p></main>
<script type="module" src="/passkey.js"></script>`);
  });
  app.post('/access/cli',cliAttemptLimiter,async(req,res)=>{
    try {
      const hash = digest(req.body.secret);
      const session = await readSessionFromRequest(req);
      const user = await updateAccounts(async users=>{
        const u = users.find(x=>x.webLink?.digest === hash);
        canEnroll(u);
        const link = u.webLink;
        requireValid(link && link.expiresAt > Date.now() && link.authVersion === (u.authVersion ?? 0) &&
          (!session || session.userId === u.userId) && await isDeviceActive(link.deviceId,u.authVersion));
        delete u.webLink;
        return u;
      });
      await logAudit({event:'cli_web_used',userId:user.userId});
      setSessionCookie(res,await signSession(user),true);
      res.json({next:'/'});
    } catch { res.sendStatus(403); }
  });
}
