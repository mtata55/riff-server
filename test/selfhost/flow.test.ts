import { it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { issueOwnerLink } from '../../src/auth/owner-setup.js';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createApp } from '../../src/index.js';
import { getProvider } from '../../src/auth/federation.js';
import { createOAuthState } from '../../src/auth/web-session.js';
import { ensureDataDir } from '../../src/store/spec-store.js';

// Drive the actual Express middleware chain without binding a TCP port.
const origin = 'https://riff.example.com';
async function request(app: ReturnType<typeof createApp>, url: string, cookie = '', body?: object, from = origin) {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  const data = body ? JSON.stringify(body) : '';
  req.url = url;
  req.method = body ? 'POST' : 'GET';
  req.headers = {host:'riff.example.com', origin:from, cookie, 'content-type':'application/json','content-length':String(Buffer.byteLength(data))};
  req.push(data); req.push(null);
  const res = new ServerResponse(req);
  let text = '';
  res.end = ((chunk: any) => { text += chunk?.toString() || ''; res.emit('finish'); return res; }) as typeof res.end;
  const finished = once(res, 'finish');
  app(req, res);
  await finished;
  socket.destroy();
  return {status:res.statusCode, text, location:res.getHeader('location'), cookie:String(res.getHeader('set-cookie') ?? '').split(';')[0]};
}

it('enrolls once, opens a private spec, then admits only the verified teammate', async () => {
  const email = 'owner@example.com';
  const guest = 'guest@example.com';
  vi.stubEnv('RIFF_OWNER_SETUP','1').stubEnv('RIFF_BASE_URL',origin).stubEnv('RIFF_SELF_SIGNUP','false')
    .stubEnv('RIFF_ADMIN_EMAIL',email).stubEnv('GOOGLE_CLIENT_ID','').stubEnv('GITHUB_CLIENT_ID','');
  vi.stubEnv('TMPDIR',process.env.RIFF_DATA_DIR!);
  try {
    // Test setup normally puts HOME inside RIFF_DATA_DIR. Use a fresh child volume.
    const store = await import('../../src/store/spec-store.js');
    const dir = await fs.mkdtemp(process.env.RIFF_DATA_DIR! + '/volume-');
    vi.spyOn(store, 'getDataDir').mockReturnValue(dir);
    await ensureDataDir();
    await (await import('../../src/store/invite-store.js')).cleanExpiredInvites();
    await (await import('../../src/store/oauth-client-store.js')).purgeNeverAuthorizedClients();
    const app = createApp();
    await expect(issueOwnerLink('login')).rejects.toThrow();
    const secret = (await issueOwnerLink('enroll'))!.split('#')[1];
    expect((await request(app,'/setup/owner','',{secret},'https://other.example.com')).status).toBe(403);
    const owner = await request(app,'/setup/owner','',{secret});
    expect(owner.status).toBe(204);
    expect((await request(app,'/setup/owner','',{secret})).status).toBe(403);
    const spec = await request(app,'/api/specs',owner.cookie,{title:'First plan',description:'Discuss'});
    expect(spec.status, spec.text).toBe(201);
    const base = '/api/specs/' + JSON.parse(spec.text).specId;
    expect((await request(app,base)).status).toBe(401);
    expect((await request(app,base,owner.cookie)).status).toBe(200);
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect((await request(app,base,owner.cookie)).status).toBe(401);
    // The launcher keeps polling its original receipt when the operator
    // replaces the unusable browser link from an SSH terminal.
    const old = '4'.repeat(64);
    const digest = createHash('sha256').update(old).digest('hex');
    await issueOwnerLink('login',digest);
    const signin = (await issueOwnerLink('login'))!.split('#')[1];
    expect((await request(app,'/setup/owner','',{secret:old})).status).toBe(403);
    const status = () => request(app,'/setup/owner/status','',{digest});
    expect((await status()).status).toBe(202);
    const attempts = await Promise.all([1,2].map(() => request(app,'/setup/owner','',{secret:signin})));
    expect(attempts.map(a=>a.status).sort()).toEqual([204,403]);
    expect((await status()).status).toBe(204);
    const renewed = attempts.find(a=>a.status === 204)!;
    expect((await request(app,base,renewed.cookie)).status).toBe(200);
    owner.cookie = renewed.cookie;
    await expect(issueOwnerLink('enroll')).rejects.toThrow();
    vi.stubEnv('RIFF_ADMIN_EMAIL','other@example.com');
    await expect(issueOwnerLink('login')).rejects.toThrow();
    vi.stubEnv('RIFF_ADMIN_EMAIL',email);
    const invite = await request(app,base+'/invite',owner.cookie,{email:guest,participantName:'guest'});
    expect(JSON.parse(invite.text).emailSent).toBe(false);
    const link = async () => JSON.parse((await request(app,base+'/invite-link',owner.cookie,{email:guest})).text).path;
    const first = await link();
    expect(JSON.parse(invite.text).inviteUrl).toBe(origin+first);
    const batch = await request(app,base+'/invite',owner.cookie,{participants:[{name:'guest',email:guest},{name:'another',email:'another@example.com'}]});
    const [one,two] = JSON.parse(batch.text).results;
    expect(one.inviteUrl).toBe(origin+first);
    expect(two.inviteUrl).not.toBe(one.inviteUrl);
    expect(Date.parse(two.expiresAt)).toBeGreaterThan(Date.now());
    expect(two.signInConfigured).toBe(false);
    await request(app,base+'/invite-link',owner.cookie,{email:guest,revoke:true});
    expect((await request(app,first)).status).toBe(404);
    const path = await link();
    vi.stubEnv('GITHUB_CLIENT_ID','client').stubEnv('GITHUB_CLIENT_SECRET','test');
    vi.stubEnv('RIFF_OWNER_SETUP','0').stubEnv('RIFF_OWNER_LINK','google:'+email);
    const loginWithProvider = (await issueOwnerLink('login'))!.split('#')[1];
    expect((await request(app,'/setup/owner','',{secret:loginWithProvider})).status).toBe(204);
    const page = await request(app,path);
    expect(page.text).toContain('Sign in with GitHub');
    expect(page.text).not.toContain('Sign in with Google');
    const exchange = vi.spyOn(getProvider('github'),'exchangeCode');
    const callback = async (primaryEmail:string, invite=true) => {
      exchange.mockResolvedValueOnce({primaryEmail,name:'guest',sub:'123'});
      const state = createOAuthState('github',invite ? {kind:'invite',inviteToken:path.split('/').pop()} : {kind:'plain'});
      return request(app,'/oauth/github/callback?code=test&state='+encodeURIComponent(state));
    };
    expect((await callback(email,false)).status).toBe(403);
    expect((await callback('wrong@example.com')).status).toBe(403);
    const accepted = await callback(guest);
    expect(accepted.location).toContain('/post-auth?spec=');
    expect((await request(app,base,accepted.cookie)).status).toBe(200);
    expect((await request(app,base+'/invite-link',accepted.cookie,{email:guest})).status).toBe(403);
    expect((await callback(guest)).cookie).toBe('');
    const opened = await request(app,base+'/discussions',owner.cookie,{topic:'Review',body:'Ready?'});
    expect(opened.status,opened.text).toBe(201);
    const thread = base+'/discussions/'+JSON.parse(opened.text).discussion.id;
    const reply = await request(app,thread+'/reply',accepted.cookie,{body:'Ready to review'});
    expect(reply.status,reply.text).toBe(200);
    expect((await request(app,thread,owner.cookie)).text).toContain('Ready to review');
  } finally { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});
