import type { Express } from 'express';
import { digest, ownerEmail } from './account-access.js';
import { joinInvitation, previewInvitation } from '../store/invite-store.js';
import { createUser, findUserByEmail } from '../store/user-store.js';
import { upsertUser } from '../store/user-registry.js';
import { readMeta } from '../store/spec-store.js';
import { isAllowedDomain } from '../middleware/auth.js';
import { readSessionFromRequest, setSessionCookie, signSession } from './web-session.js';
import { logAudit } from './audit-log.js';
import type { MagicInvite } from '../models/types.js';
import { listAvailableProviders } from './federation.js';

const escape = (text:string) => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

export async function target(i:MagicInvite) {
  if (!i.specId || !isAllowedDomain(i.email)) throw Error('Invalid invitation');
  const meta = await readMeta(i.specId);
  const participant = meta.participants.find(p=>p.email?.trim().toLowerCase() === i.email);
  if (!participant || meta.createdByEmail?.trim().toLowerCase() !== i.invitedBy) throw Error('Membership changed');
  const account = await findUserByEmail(i.email);
  if (account?.disabledAt) throw Error('Account disabled');
  return {meta, participant, account};
}

export function registerJoin(app:Express) {
  // The bearer secret stays in the fragment until the human presses Join.
  app.get('/access/invite/:hash', async (req,res) => {
    try {
      const invite = await previewInvitation(req.params.hash);
      if (!invite) throw Error('Unavailable');
      const {meta,account} = await target(invite);
      if (account?.cliJoin?.inviteDigest === req.params.hash) throw Error('Already joined');
      const session = await readSessionFromRequest(req);
      const existing = account || invite.email === ownerEmail();
      if (!existing && invite.invitedBy !== ownerEmail()) {
        res.status(403).send('Ask the server owner for a private invitation first.'); return;
      }
      const login = existing && session?.email !== invite.email;
      const wrongAccount = session && session.email !== invite.email;
      res.set('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'")
        .send(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join Riff</title><link rel="stylesheet" href="/passkey.css"><main><h1>Join ${escape(meta.title)}</h1>
<p>Riff is a place to write and discuss specs with your team and your AI agents.</p>
<p>${escape(invite.inviterName)} (${escape(invite.invitedBy)}) invited <strong>${escape(invite.email)}</strong>.</p>
${!existing && !wrongAccount ? '<p>After you click Join, your browser will ask for your fingerprint, face or device PIN to save a passkey.</p>' : ''}
${login && !wrongAccount ? '<p>Sign in to the invited account first, then press Join.</p><button id="passkey-login">Sign in with passkey</button>' +
  (listAvailableProviders().length ? ' <a href="/" target="_blank" rel="noopener">Sign in with your provider in a new tab</a>' : '') : ''}
${wrongAccount ? '<p>You are signed in with a different account. Open the original private link in a separate browser profile.</p>' : '<button id="join">Join</button>'}
${process.env.RIFF_CLI_JOIN_ADVERTISE === '1' && !wrongAccount ? `<p>Prefer a terminal? Use Node 22 or newer. The command contains a private link that can stay in shell history and npm logs. For hidden paste run <code>npx -y getriff@latest join</code> without arguments.</p><button id="copy-join" hidden>Copy terminal command</button>` : ''}<p id="message" role="status"></p></main>
<script type="module" src="/passkey.js"></script>`);
    } catch { res.status(410).send('This invitation is unavailable. Ask for a new link.'); }
  });

  app.post('/access/invite/:hash', async (req,res) => {
    try {
      const secret = req.body?.secret;
      if (typeof secret !== 'string' || digest(secret) !== req.params.hash) throw Error('Invalid invitation');
      const result = await joinInvitation(secret,async invite => {
        const {participant,account} = await target(invite);
        if (account?.cliJoin?.inviteDigest === req.params.hash) throw Error('Already joined');
        const session = await readSessionFromRequest(req);
        const next = '/#/spec/' + encodeURIComponent(invite.specId!);
        if (account) {
          if (!session || session.userId !== account.userId) throw Error('Sign in first');
          return {user:account,created:false,next};
        }
        if (session || invite.invitedBy !== ownerEmail() || invite.email === ownerEmail()) throw Error('Owner invitation required');
        // Strict create, never upsert. A competing account creation must fail.
        const user = await createUser({email:invite.email,displayName:participant.name,vouchedByOwner:true});
        return {user,created:true,next};
      });
      const {user,created,next} = result;
      await logAudit({event:'invite_joined',userId:user.userId,ip:req.ip,meta:{created}});
      if (created) {
        await upsertUser(user.email,user.displayName);
        setSessionCookie(res,await signSession({userId:user.userId,email:user.email}),true);
      }
      res.json({created,next});
    } catch { res.status(403).json({error:'Invitation unavailable or wrong account.'}); }
  });
}
