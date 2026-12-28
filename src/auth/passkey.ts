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

async function currentUser(req:Request) {
  const session = await readSessionFromRequest(req);
  if (!session) throw Error('Sign in first');
  const user = await findUserById(session.userId);
  if (!user || user.stub || user.disabledAt || user.authVersion !== session.authVersion) throw Error('Session expired');
  return user;
}

export function registerPasskeys(app:Express) {
  app.use('/access', passkeyLimiter, (req,res,next) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});
    if (!enabled()) { res.sendStatus(404); return; }
    if (req.method !== 'GET' && (req.headers.origin !== process.env.RIFF_BASE_URL || !req.is('application/json'))) {
      res.sendStatus(403); return;
    }
    next();
  });
  registerJoin(app);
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
    try {
      const rpID = new URL(process.env.RIFF_BASE_URL!).hostname;
      const user = mode === 'register' ? await currentUser(req) : undefined;
      const options = user ? await generateRegistrationOptions({
        rpName:'Riff',rpID,userName:user.email,userID:new Uint8Array(Buffer.from(user.userId)),
        authenticatorSelection:{residentKey:'required',userVerification:'required'},
        excludeCredentials:user.passkeys?.map(({id})=>({id})),timeout:ttl,
      }) : await generateAuthenticationOptions({rpID,userVerification:'required',timeout:ttl});
      for (const [id,entry] of pending) if (entry.expires <= Date.now()) pending.delete(id);
      if (pending.size >= 4096) { res.sendStatus(429); return; }
      const id = randomBytes(32).toString('base64url');
      pending.set(id,{challenge:options.challenge,expires:Date.now()+ttl,userId:user?.userId,version:user?.authVersion});
      res.cookie(cookie,id,{httpOnly:true,secure:true,sameSite:'strict',path:'/',maxAge:ttl});
      res.json(options);
    } catch { res.sendStatus(403); }
  });
  app.post('/access/:mode/verify', async (req,res) => {
    try {
      const id = parseCookies(req)[cookie];
      const entry = pending.get(id);
      pending.delete(id);
      if (!entry || entry.expires <= Date.now()) throw Error('Invalid challenge');
      const expectedOrigin = process.env.RIFF_BASE_URL!;
      const checks = {expectedOrigin,expectedRPID:new URL(expectedOrigin).hostname,
        expectedChallenge:entry.challenge,requireUserVerification:true};
      const response = req.body;
      if (entry.userId && req.params.mode === 'register') {
        const user = await currentUser(req);
        if (user.userId !== entry.userId || user.authVersion !== entry.version) throw Error('Session changed');
        const result = await verifyRegistrationResponse({...checks,response});
        if (!result.verified || !result.registrationInfo) throw Error('Registration rejected');
        const {credential} = result.registrationInfo;
        await updateAccounts(users => {
          const account = users.find(u=>u.userId === user.userId);
          if (!account || account.disabledAt || account.authVersion !== entry.version ||
            users.some(u=>u.passkeys?.some(k=>k.id === credential.id))) throw Error('Cannot register');
          (account.passkeys ??= []).push({id:credential.id,publicKey:Buffer.from(credential.publicKey).toString('base64url'),counter:credential.counter});
        });
        await logAudit({event:'passkey_added',userId:user.userId,ip:req.ip});
      } else if (!entry.userId && req.params.mode === 'login') {
        const user = await findCredentialOwner(response.id);
        const key = user?.passkeys?.find(k=>k.id === response.id);
        if (!user || !key || user.disabledAt || response.response.userHandle !== Buffer.from(user.userId).toString('base64url')) {
          throw Error('Unknown passkey');
        }
        const result = await verifyAuthenticationResponse({...checks,response,
          credential:{...key,publicKey:new Uint8Array(Buffer.from(key.publicKey,'base64url'))}});
        if (!result.verified) throw Error('Invalid assertion');
        await updateAccounts(users => {
          const account = users.find(u=>u.userId === user.userId);
          const saved = account?.passkeys?.find(k=>k.id === key.id);
          if (!account || account.disabledAt || !saved || saved.counter !== key.counter ||
              account.authVersion !== user.authVersion) throw Error('Credential changed');
          saved.counter = result.authenticationInfo.newCounter;
        });
        await startSession(res,user);
        await logAudit({event:'passkey_login',userId:user.userId,ip:req.ip});
      } else throw Error('Wrong ceremony');
      res.json({ok:true});
    } catch { res.sendStatus(403); }
  });
}
