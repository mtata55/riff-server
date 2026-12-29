import { registerCliJoin } from './cli-join.js';
import { registerJoin } from './join.js';
import { randomBytes } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { generateRegistrationOptions, generateAuthenticationOptions,
  verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { enabled, redeemRecovery } from './account-access.js';
import { findUserById, findCredentialOwner, updateAccounts, type User } from '../store/user-store.js';
import { readSessionFromRequest, signSession, setSessionCookie, parseCookies } from './web-session.js';
import { logAudit } from './audit-log.js';
import { passkeyLimiter } from './rate-limit.js';

const ttl = 180_000;
const cookie = '__Host-riff-challenge';
type Pending = { challenge:string; expires:number; userId?:string; version?:number };
const pending = new Map<string, Pending>();

async function startSession(res:Response, user:User) {
  setSessionCookie(res, await signSession(user), true);
}

// Keep diagnostics independent of exception messages and request data.
type Reason = 'wrong_origin' | 'wrong_content_type' | 'missing_session' | 'invalid_session' | 'session_changed' | 'session_lookup'
  | 'options_generation' | 'challenge_capacity' | 'challenge_lookup' | 'challenge_missing'
  | 'challenge_expired' | 'wrong_ceremony' | 'registration_rejected' | 'authentication_rejected'
  | 'credential_lookup' | 'unknown_credential' | 'credential_changed' | 'duplicate_credential'
  | 'account_write' | 'session_issue' | 'audit_write' | 'response_write';

class Refusal extends Error {
  constructor(readonly reason:Reason) { super(); }
}

function diagnose(mode:'login'|'register', stage:'options'|'verify', reason:Reason, error?:unknown) {
  const code = error instanceof Refusal ? error.reason : reason;
  console.warn(`[passkey] ceremony=${mode} stage=${stage} reason=${code}`);
}

async function currentUser(req:Request) {
  const session = await readSessionFromRequest(req);
  if (!session) throw new Refusal('missing_session');
  const user = await findUserById(session.userId);
  if (!user || user.stub || user.disabledAt || user.authVersion !== session.authVersion) throw new Refusal('invalid_session');
  return user;
}

export function registerPasskeys(app:Express) {
  app.use('/access', passkeyLimiter, (req,res,next) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});
    if (!enabled()) { res.sendStatus(404); return; }
    if (req.method !== 'GET' && (req.headers.origin !== process.env.RIFF_BASE_URL || !req.is('application/json'))) {
      const [,mode,stage] = req.path.split('/');
      if ((mode === 'register' || mode === 'login') && (stage === 'options' || stage === 'verify')) {
        diagnose(mode,stage,req.headers.origin !== process.env.RIFF_BASE_URL ? 'wrong_origin' : 'wrong_content_type');
      }
      res.sendStatus(403); return;
    }
    next();
  });
  registerJoin(app);
  registerCliJoin(app);
  app.get('/access/recover', (_req,res) => {
    res.send(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Recover Riff</title><link rel="stylesheet" href="/passkey.css">
<h1>Recover access</h1><p>This signs out your other devices and replaces your passkeys.</p>
<button id="recover">Recover my account</button><p id="message" role="status"></p>
<script type="module" src="/passkey.js"></script>`);
  });
  app.post('/access/recover', async (req,res) => {
    try {
      const user = await redeemRecovery(String(req.body?.secret));
      await startSession(res,user);
      res.json({next:'/'});
    } catch { res.sendStatus(403); }
  });
  app.post('/access/:mode/options', async (req,res) => {
    const mode = req.params.mode;
    if (mode !== 'register' && mode !== 'login') { res.sendStatus(404); return; }
    let reason:Reason = 'session_lookup';
    try {
      const rpID = new URL(process.env.RIFF_BASE_URL!).hostname;
      const user = mode === 'register' ? await currentUser(req) : undefined;
      reason = 'options_generation';
      const options = user ? await generateRegistrationOptions({
        rpName:'Riff',rpID,userName:user.email,userID:new Uint8Array(Buffer.from(user.userId)),
        authenticatorSelection:{residentKey:'required',userVerification:'required'},
        excludeCredentials:user.passkeys?.map(({id})=>({id})),timeout:ttl,
      }) : await generateAuthenticationOptions({rpID,userVerification:'required',timeout:ttl});
      for (const [id,entry] of pending) if (entry.expires <= Date.now()) pending.delete(id);
      if (pending.size >= 4096) {
        diagnose(mode,'options','challenge_capacity');
        res.sendStatus(429); return;
      }
      reason = 'response_write';
      const id = randomBytes(32).toString('base64url');
      pending.set(id,{challenge:options.challenge,expires:Date.now()+ttl,userId:user?.userId,version:user?.authVersion});
      res.cookie(cookie,id,{httpOnly:true,secure:true,sameSite:'strict',path:'/',maxAge:ttl});
      res.json(options);
    } catch (error) {
      diagnose(mode,'options',reason,error);
      res.sendStatus(403);
    }
  });
  app.post('/access/:mode/verify', async (req,res) => {
    const mode = req.params.mode;
    if (mode !== 'register' && mode !== 'login') { res.sendStatus(404); return; }
    let reason:Reason = 'challenge_lookup';
    try {
      const id = parseCookies(req)[cookie];
      const entry = pending.get(id);
      pending.delete(id);
      if (!entry) throw new Refusal('challenge_missing');
      if (entry.expires <= Date.now()) throw new Refusal('challenge_expired');
      const expectedOrigin = process.env.RIFF_BASE_URL!;
      const checks = {expectedOrigin,expectedRPID:new URL(expectedOrigin).hostname,
        expectedChallenge:entry.challenge,requireUserVerification:true};
      const response = req.body;
      if (entry.userId && mode === 'register') {
        reason = 'session_lookup';
        const user = await currentUser(req);
        if (user.userId !== entry.userId || user.authVersion !== entry.version) throw new Refusal('session_changed');
        reason = 'registration_rejected';
        const result = await verifyRegistrationResponse({...checks,response});
        if (!result.verified || !result.registrationInfo) throw new Refusal('registration_rejected');
        const {credential} = result.registrationInfo;
        reason = 'account_write';
        await updateAccounts(users => {
          const account = users.find(u=>u.userId === user.userId);
          if (!account || account.disabledAt || account.authVersion !== entry.version) throw new Refusal('session_changed');
          if (users.some(u=>u.passkeys?.some(k=>k.id === credential.id))) throw new Refusal('duplicate_credential');
          (account.passkeys ??= []).push({id:credential.id,publicKey:Buffer.from(credential.publicKey).toString('base64url'),counter:credential.counter});
        });
        reason = 'audit_write';
        await logAudit({event:'passkey_added',userId:user.userId,ip:req.ip});
      } else if (!entry.userId && mode === 'login') {
        reason = 'credential_lookup';
        const user = await findCredentialOwner(response.id);
        const key = user?.passkeys?.find(k=>k.id === response.id);
        if (!user || !key || user.disabledAt || response.response.userHandle !== Buffer.from(user.userId).toString('base64url')) {
          throw new Refusal('unknown_credential');
        }
        reason = 'authentication_rejected';
        const result = await verifyAuthenticationResponse({...checks,response,
          credential:{...key,publicKey:new Uint8Array(Buffer.from(key.publicKey,'base64url'))}});
        if (!result.verified) throw new Refusal('authentication_rejected');
        reason = 'account_write';
        await updateAccounts(users => {
          const account = users.find(u=>u.userId === user.userId);
          const saved = account?.passkeys?.find(k=>k.id === key.id);
          if (!account || account.disabledAt || !saved || saved.counter !== key.counter ||
              account.authVersion !== user.authVersion) throw new Refusal('credential_changed');
          saved.counter = result.authenticationInfo.newCounter;
        });
        reason = 'session_issue';
        await startSession(res,user);
        reason = 'audit_write';
        await logAudit({event:'passkey_login',userId:user.userId,ip:req.ip});
      } else throw new Refusal('wrong_ceremony');
      reason = 'response_write';
      res.json({ok:true});
    } catch (error) {
      diagnose(mode,'verify',reason,error);
      res.sendStatus(403);
    }
  });
}
