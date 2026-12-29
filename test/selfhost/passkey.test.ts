import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { createApp } from '../../src/index.js';
import * as devices from '../../src/store/token-store.js';
import { revokeDevice } from '../../src/store/token-store.js';
import { manageAccount } from '../../src/auth/account-access.js';
import { createOAuthState, signSession } from '../../src/auth/web-session.js';
import { getProvider } from '../../src/auth/federation.js';
import { issueDeviceForBrowserSession, tokenForRefreshToken } from '../../src/auth/oauth-server.js';
import { authenticateToken } from '../../src/middleware/auth.js';
import { createUser, findUserByEmail } from '../../src/store/user-store.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { connectAs } from '../helpers/mcp-auth-client.js';
import { request, origin } from './request.js';

const app = createApp();
const admin = 'owner@example.com';
let ownerCookie:string, guest:string, spec:string;
const cli = '/cli/authorize?redirect_uri=' + encodeURIComponent('http://localhost:3456/callback') + '&state=test';
beforeEach(async () => {
  vi.stubEnv('RIFF_BASE_URL',origin).stubEnv('RIFF_INVITE_PASSKEYS','1').stubEnv('RIFF_ADMIN_EMAIL',admin)
    .stubEnv('GOOGLE_CLIENT_ID','').stubEnv('GITHUB_CLIENT_ID','').stubEnv('RIFF_SELF_SIGNUP','false');
  await ensureDataDir();
  const user = await findUserByEmail(admin) ?? await createUser({email:admin, displayName:'Owner',provider:{type:'bootstrap',sub:'owner'}});
  ownerCookie = 'riff_session=' + await signSession(user);
  guest = randomBytes(5).toString('hex')+'@example.com';
  spec = await makeSpec(ownerCookie);
});
afterEach(()=>{vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();});

async function makeSpec(cookie:string) {
  const r = await request(app,'/api/specs',cookie,{title:'Private plan',description:'Discuss'});
  expect(r.status,r.text).toBe(201);
  return '/api/specs/'+JSON.parse(r.text).specId;
}

async function invite(email=guest,cookie=ownerCookie,base=spec) {
  const r = await request(app,base+'/invite',cookie,{email,participantName:email.split('@')[0]});
  expect(r.status,r.text).toBeLessThan(300);
  const {inviteUrl,signInConfigured} = JSON.parse(r.text);
  expect(signInConfigured).toBe(true);
  const {pathname,hash} = new URL(inviteUrl);
  const secret = hash.slice(1);
  return {pathname,secret,join:(cookie='',from=origin)=>request(app,pathname,cookie,{secret},from)};
}

// Exercise the real verifier with a software authenticator and a fresh ES256 key.
const sha = (value:string|Buffer)=>createHash('sha256').update(value).digest();
const b64 = (value:Uint8Array)=>Buffer.from(value).toString('base64url');
function authenticator() {
  const pair = generateKeyPairSync('ec',{namedCurve:'P-256'});
  const {x,y} = pair.publicKey.export({format:'jwk'});
  const cose = isoCBOR.encode(new Map<number,number|Buffer>([
    [1,2],[3,-7],[-1,1],[-2,Buffer.from(x!,'base64url')],[-3,Buffer.from(y!,'base64url')],
  ]));
  const cred = randomBytes(32);
  const id = b64(cred);
  let userHandle:string;
  function answer(data:any, mode:'register'|'login', host='riff.example.com', uv=true, from=origin) {
    const register = mode === 'register';
    if (register) userHandle = data.user.id;
    const client = Buffer.from(JSON.stringify({challenge:data.challenge,origin:from,type:register?'webauthn.create':'webauthn.get'}));
    const auth = Buffer.concat([sha(host),Buffer.from([(register?64:0)|(uv?4:0)|1,0,0,0,0])]);
    const response = register ? {attestationObject:b64(isoCBOR.encode(new Map<string,any>([
      ['fmt','none'],['attStmt',new Map()],['authData',Buffer.concat([auth,Buffer.alloc(16),Buffer.from([0,32]),cred,cose])],
    ])))} : {userHandle,authenticatorData:b64(auth),signature:b64(sign('sha256',Buffer.concat([auth,sha(client)]),pair.privateKey))};
    return {id,rawId:id,type:'public-key',clientExtensionResults:{},response:{...response,clientDataJSON:b64(client)}};
  }
  const verify = async (mode:'register'|'login', session='', host='riff.example.com', uv=true, from=origin) => {
    const path = '/access/'+mode;
    const options = await request(app,path+'/options',session,{});
    expect(options.status).toBe(200);
    const body = answer(JSON.parse(options.text),mode,host,uv,from);
    return () => request(app,path+'/verify',[session,options.cookie].filter(Boolean).join('; '),body);
  };
  return Object.assign(verify,{answer});
}

it('previews without consuming, joins once, registers and signs in with a passkey and authorizes the CLI',async()=>{
  const {join,pathname,secret} = await invite();
  for (let i=0;i<2;i++) {
    const r = await request(app,pathname);
    expect(r.status).toBe(200);
    expect(r.text).toContain(guest);
    expect(r.text).toContain('Private plan');
    expect(r.text).toContain(admin);
    expect(r.text).toContain('write and discuss specs');
    expect(r.text).toContain('fingerprint, face or device PIN');
    expect(r.text).not.toContain(secret);
    expect(r.cookie).toBe('');
  }
  expect(await findUserByEmail(guest)).toBeNull();
  expect((await join('','https://other.example.com')).status).toBe(403);
  expect((await request(app,pathname,'',{secret:secret+'x'})).status).toBe(403);
  const pair = await Promise.all([join(),join()]);
  expect(pair.map(r=>r.status).sort()).toEqual([200,403]);
  const accepted = pair.find(r=>r.status===200)!;
  expect(JSON.parse(accepted.text).next).toBe('/#/spec/'+spec.split('/').pop());
  expect((await join()).status).toBe(403);
  expect(await findUserByEmail(guest)).toMatchObject({vouchedByOwner:true,emailVerified:false});
  expect((await request(app,spec,accepted.cookie)).status).toBe(200);
  const key = authenticator();
  const register = await key('register',accepted.cookie);
  expect((await register()).status).toBe(200);
  expect((await register()).status).toBe(403);
  expect((await request(app,cli)).text).toContain('Sign in with passkey');
  for (const attempt of [await key('login','','other.example.com'), await key('login','','riff.example.com',false),
    await key('login','','riff.example.com',true,'https://other.example.com')]) expect((await attempt()).status).toBe(403);
  const login = await key('login');
  const signedIn = await login();
  expect(signedIn.status).toBe(200);
  expect((await login()).status).toBe(403);
  expect((await request(app,spec,signedIn.cookie)).status).toBe(200);
  expect((await request(app,cli,signedIn.cookie)).text).toContain('access_token');
  expect((await (await authenticator()('register',ownerCookie))()).status).toBe(200);
});

it('rejects expired and revoked links, disabled settings and stale challenges', async()=>{
  const link = await invite();
  vi.stubEnv('RIFF_INVITE_PASSKEYS','0');
  expect((await link.join()).status).toBe(404);
  expect((await request(app,'/access/login/options','',{})).status).toBe(404);
  expect((await request(app,cli)).text).not.toContain('Sign in with passkey');
  vi.stubEnv('RIFF_INVITE_PASSKEYS','1');
  await request(app,spec+'/invite-link',ownerCookie,{email:guest,revoke:true});
  expect((await link.join()).status).toBe(403);
  const next = await invite();
  const ceremony = await authenticator()('register',ownerCookie);
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(Date.now()+49*3600_000);
  expect((await ceremony()).status).toBe(403);
  expect((await next.join()).status).toBe(403);
});

it('requires existing users and the owner to authenticate first and refuses account creation by non-owners', async()=>{
  const member = await createUser({email:guest,displayName:'Member'});
  const session = 'riff_session='+await signSession(member);
  const link = await invite();
  expect((await link.join()).status).toBe(403);
  expect((await link.join(ownerCookie)).status).toBe(403);
  const accepted = await link.join(session);
  expect(accepted.status).toBe(200);
  expect(accepted.cookie).toBe('');
  const other = await makeSpec(session);
  const ownerLink = await invite(admin,session,other);
  expect((await ownerLink.join()).status).toBe(403);
  const unknown = 'new-'+guest;
  expect((await (await invite(unknown,session,other)).join()).status).toBe(403);
  expect(await findUserByEmail(unknown)).toBeNull();
  await expect(manageAccount('recover-user',admin)).rejects.toThrow();
  await expect(manageAccount('remove-user',admin)).rejects.toThrow();
});

it('requires explicit SSH approval to link a vouched email to a provider',async()=>{
  await (await invite()).join();
  vi.stubEnv('GITHUB_CLIENT_ID','test').stubEnv('GITHUB_CLIENT_SECRET','fixture');
  const exchange = vi.spyOn(getProvider('github'),'exchangeCode');
  const callback = () => {
    exchange.mockResolvedValueOnce({primaryEmail:guest,name:'Member',sub:guest});
    return request(app,'/oauth/github/callback?code=test&state='+createOAuthState('github',{kind:'plain'}));
  };
  expect((await callback()).status).toBe(403);
  await manageAccount('approve-link',guest,'github');
  expect((await callback()).status).toBe(302);
  expect((await findUserByEmail(guest))?.allowLink).toBeUndefined();
});

it('rotates recovery links and invalidates browser, passkey, device and pending invitations on removal',async()=>{
  const first = await (await invite()).join();
  const user = (await findUserByEmail(guest))!;
  const key = authenticator();
  expect((await (await key('register',first.cookie))()).status).toBe(200);
  const device = await issueDeviceForBrowserSession({userId:user.userId});
  const issue = async () => new URL(await manageAccount('recover-user',guest)).hash.slice(1);
  const redeem = (secret:string,from=origin)=>request(app,'/access/recover','',{secret},from);
  const old = await issue();
  const secret = await issue();
  expect((await request(app,'/access/recover')).cookie).toBe('');
  expect((await redeem(old)).status).toBe(403);
  expect((await redeem(secret,'https://elsewhere.example.com')).status).toBe(403);
  expect(await authenticateToken(device.access_token)).toBeTruthy();
  const recovered = await redeem(secret);
  expect(recovered.status).toBe(200);
  expect((await redeem(secret)).status).toBe(403);
  expect((await request(app,spec,first.cookie)).status).toBe(401);
  expect((await request(app,spec,recovered.cookie)).status).toBe(200);
  expect((await (await key('login'))()).status).toBe(403);
  expect(await authenticateToken(device.access_token)).toBeNull();
  expect((await tokenForRefreshToken({refreshToken:device.refresh_token})).ok).toBe(false);
  const pending = await invite();
  const unused = await issue();
  const second = await issueDeviceForBrowserSession({userId:user.userId});
  expect(await authenticateToken(second.access_token)).toBeTruthy();
  const nextKey = authenticator();
  expect((await (await nextKey('register',recovered.cookie))()).status).toBe(200);
  const assertion = await nextKey('login');
  await manageAccount('remove-user',guest);
  expect((await assertion()).status).toBe(403);
  expect((await redeem(unused)).status).toBe(403);
  expect((await request(app,pending.pathname)).status).toBe(410);
  expect((await pending.join(recovered.cookie)).status).toBe(403);
  expect((await request(app,spec,recovered.cookie)).status).toBe(401);
  expect(await authenticateToken(second.access_token)).toBeNull();
  expect((await tokenForRefreshToken({refreshToken:second.refresh_token})).ok).toBe(false);
  await expect(manageAccount('recover-user',guest)).rejects.toThrow();
});

it('refuses removed recipients before issuing links on REST, web and MCP', async()=>{
  await (await invite()).join();
  await manageAccount('remove-user',guest);
  const recipient = {name:guest.split('@')[0], email:guest.toUpperCase()};
  const participants = [{name:'Other',email:'other@example.com'},recipient];
  for (const [route, body] of [
    ['/invite',{email:recipient.email,participantName:recipient.name}],
    ['/invite',{participants}],
    ['/invite-link',{email:recipient.email}],
  ] as const) {
    const r = await request(app,spec+route,ownerCookie,body);
    expect(r.status).toBe(400);
    expect(JSON.parse(r.text).error).toContain('removed');
    expect(r.text).not.toMatch(/inviteUrl|mtk_|access\/invite/);
  }
  const agent = await connectAs({email:admin,name:'Owner'});
  try {
    await agent.client.callTool({name:'enter_spec_mode',arguments:{specId:spec.split('/').pop()}});
    const r = await agent.client.callTool({name:'invite_participant',arguments:{participants}});
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('removed');
    expect(JSON.stringify(r)).not.toMatch(/inviteUrl|mtk_/);
  } finally { await agent.close(); }
  expect((await request(app,spec,ownerCookie)).text).not.toContain('other@example.com');
});

it.each(['join','recover'])('retries registration without redeeming %s again',async mode=>{
  const invitation = await invite();
  let pathname = invitation.pathname, secret = invitation.secret;
  if (mode === 'recover') {
    await invitation.join();
    pathname = '/access/recover';
    secret = new URL(await manageAccount('recover-user',guest)).hash.slice(1);
  }
  const button:any = {};
  const message:any = {after:vi.fn()};
  const link:any = {};
  const key = authenticator();
  const create = vi.fn().mockRejectedValueOnce(new DOMException('Cancelled','NotAllowedError'))
    .mockImplementation(async ({publicKey})=>({toJSON:()=>key.answer(publicKey,'register')}));
  const history = {replaceState:vi.fn()};
  const replace = vi.fn();
  let session = '', challenge = '';
  const fetch = vi.fn(async (path:string, options:any) => {
    const response = await request(app,path,[session,challenge].filter(Boolean).join('; '),JSON.parse(options.body));
    if (response.cookie.startsWith('riff_session=')) session = response.cookie;
    if (response.cookie.startsWith('__Host-riff-challenge=')) challenge = response.cookie;
    return new Response(response.text,{status:response.status});
  });
  vi.stubGlobal('document',{
    querySelector:(id:string)=>id==='#'+mode?button:id==='#message'?message:null,
    createElement:()=>link,
  });
  vi.stubGlobal('location',{pathname,hash:'#'+secret,replace});
  vi.stubGlobal('history',history);
  vi.stubGlobal('navigator',{credentials:{create}});
  vi.stubGlobal('PublicKeyCredential',{parseCreationOptionsFromJSON:(o:unknown)=>o});
  vi.stubGlobal('fetch',fetch);
  try {
    vi.resetModules();
    await import('../../public/passkey.js');
    expect(fetch).not.toHaveBeenCalled();
    expect(history.replaceState).toHaveBeenCalledWith(null,'',pathname);
    await button.onclick();
    expect(create).toHaveBeenCalledOnce();
    expect(message.textContent).toMatch(/cancelled.*home page.*ask the owner for a new link/);
    expect(link.textContent).toBe('Continue to Riff');
    expect(link.href).toBe(mode==='recover'?'/':'/#/spec/'+spec.split('/').pop());
    expect((await request(app,spec,session)).status).toBe(200);
    expect(button.textContent).toBe('Try again');
    expect(button.disabled).toBe(false);
    await button.onclick();
    expect(fetch.mock.calls.map(([path])=>path)).toEqual([pathname,'/access/register/options','/access/register/options','/access/register/verify']);
    expect(replace).toHaveBeenCalledWith(link.href);
    expect((await findUserByEmail(guest))?.passkeys).toHaveLength(1);
  } finally { vi.unstubAllGlobals(); }
});

it('distinguishes browser support, network and refusal without echoing server details', async()=>{
  vi.stubGlobal('document',{querySelector:()=>null});
  vi.stubGlobal('location',{pathname:'/'});
  try {
    const {passkey,passkeyMessage} = await import('../../public/passkey.js');
    const reason = () => passkey('register').catch(passkeyMessage);
    vi.stubGlobal('PublicKeyCredential',undefined);
    expect(await reason()).toContain('browser does not support');
    vi.stubGlobal('PublicKeyCredential',{parseCreationOptionsFromJSON:vi.fn()});
    vi.stubGlobal('navigator',{credentials:{create:vi.fn()}});
    vi.stubGlobal('fetch',vi.fn().mockRejectedValueOnce(new Error('private detail'))
      .mockResolvedValueOnce(new Response('private detail',{status:403})));
    expect(await reason()).toMatch(/^Network error/);
    expect(await reason()).toBe('The server refused the request. Check your session and try again.');
  } finally { vi.unstubAllGlobals(); }
});

it('logs only fixed passkey failure codes for options and verify',async()=>{
  const warn = vi.spyOn(console,'warn').mockImplementation(()=>{});
  const body = {secret:'sensitive',id:'private-credential',challenge:'private-challenge'};
  await request(app,'/access/register/options','riff_session=private-cookie',body);
  const options = await request(app,'/access/register/options',ownerCookie,{});
  await request(app,'/access/register/verify',ownerCookie+'; '+options.cookie,body);
  await request(app,'/access/login/verify','',body);
  await request(app,'/access/private-input/verify','',body);
  expect(warn.mock.calls).toEqual([
    ['[passkey] ceremony=register stage=options reason=missing_session'],
    ['[passkey] ceremony=register stage=verify reason=registration_rejected'],
    ['[passkey] ceremony=login stage=verify reason=challenge_missing'],
  ]);
});

it('expires recovery links and records actions without bearer secrets', async()=>{
  const invitation = await invite();
  const accepted = await invitation.join();
  const key = authenticator();
  await (await key('register',accepted.cookie))();
  await (await key('login'))();
  const secret = new URL(await manageAccount('recover-user',guest)).hash.slice(1);
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(Date.now()+16*60_000);
  expect((await request(app,'/access/recover','',{secret})).status).toBe(403);
  await manageAccount('remove-user',guest);
  const {readAuditLog} = await import('../../src/auth/audit-log.js');
  const user = (await findUserByEmail(guest))!;
  const entries = (await readAuditLog()).filter(e=>e.userId===user.userId);
  expect(entries.map(e=>e.event)).toEqual(['invite_joined','passkey_added','passkey_login','recovery_issued','user_removed']);
  expect(JSON.stringify(entries)).not.toContain(secret);
  expect(JSON.stringify(entries)).not.toContain(invitation.secret);
});

it('limits repeated requests and denies cross-origin registration',async()=>{
  expect((await request(app,'/access/register/options',ownerCookie,{},'https://other.example.com')).status).toBe(403);
  expect((await request(app,'/access/register/options','',{})).status).toBe(403);
  vi.stubEnv('RIFF_DISABLE_RATE_LIMIT','false');
  let status = 0;
  for (let i=0;i<41;i++) status = (await request(app,'/access/recover')).status;
  expect(status).toBe(429);
});

async function terminal(link = invite()) {
  const {secret,pathname,join} = await link;
  const preview = '/cli/join/' + pathname.split('/').pop();
  const view = () => request(app,preview,'',undefined,null);
  const r = await view();
  expect(r.status).toBe(200);
  const fields = JSON.parse(r.text);
  const refreshToken = 'rrt_' + randomBytes(32).toString('base64url');
  const body = {secret,revision:fields.revision,refreshToken};
  const claim = (changes = {}, auth?:string) => request(app,'/cli/join','',{...body,...changes},null,auth);
  return {view,claim,join,fields,body};
}

it('previews without mutation, accepts only a bound CLI retry, and stops after ordinary rotation',async()=>{
  const {view,claim,join,fields,body} = await terminal();
  expect(fields).toMatchObject({invitedBy:admin,email:guest,title:'Private plan'});
  expect((await view()).status).toBe(200);
  expect((await request(app,'/cli/join','',body)).status).toBe(403);
  expect((await claim({revision:'stale'})).status).toBe(403);
  expect((await claim({refreshToken:'rrt_bad'})).status).toBe(403);
  expect((await claim({secret:body.secret+'a'})).status).toBe(403);
  expect(await findUserByEmail(guest)).toBeNull();
  const first = await claim();
  expect(first.status).toBe(200);
  const {deviceId,accessToken,expiresIn} = JSON.parse(first.text);
  expect(expiresIn).toBe(900);
  expect(await authenticateToken(accessToken)).toMatchObject({email:guest,deviceId});
  expect((await view()).status).toBe(410);
  expect((await join()).status).toBe(403);
  expect((await claim({refreshToken:'rrt_'+randomBytes(32).toString('base64url')})).status).toBe(403);
  expect(JSON.parse((await claim()).text).deviceId).toBe(deviceId);
  expect((await tokenForRefreshToken({deviceId,refreshToken:body.refreshToken})).ok).toBe(true);
  expect((await claim()).status).toBe(403);
  expect(await authenticateToken(accessToken)).toBeTruthy();
});

it('requires an existing bearer for another invitation and never issues another device',async()=>{
  const first = await terminal();
  const {accessToken} = JSON.parse((await first.claim()).text);
  const next = await terminal(invite(guest,ownerCookie,await makeSpec(ownerCookie)));
  expect(next.fields.requiresExistingAccount).toBe(true);
  expect((await next.claim()).status).toBe(403);
  const accepted = await next.claim({refreshToken:undefined},accessToken);
  expect(JSON.parse(accepted.text)).toEqual({created:false,specId:next.fields.specId});
  expect((await next.claim({refreshToken:undefined},accessToken)).status).toBe(403);
});

it('serializes terminal claims with browser Join',async()=>{
  const {claim,join} = await terminal();
  const results = await Promise.all([claim(),join()]);
  expect(results.map(r=>r.status).sort()).toEqual([200,403]);
});

it('issues a one-use browser sign-in only until a login method is added',async()=>{
  const {claim} = await terminal();
  const {accessToken} = JSON.parse((await claim()).text);
  const issue = () => request(app,'/cli/web-link','',{},null,accessToken);
  const {url} = JSON.parse((await issue()).text);
  const secret = new URL(url).hash.slice(1);
  expect((await request(app,'/access/cli')).text).not.toContain(secret);
  const redeem = (cookie='',from=origin) => request(app,'/access/cli',cookie,{secret},from);
  expect((await redeem('','https://other.example.com')).status).toBe(403);
  expect((await redeem(ownerCookie)).status).toBe(403);
  const {cookie} = await redeem();
  expect(cookie).toContain('riff_session=');
  expect((await redeem()).status).toBe(403);
  const pending = JSON.parse((await issue()).text);
  expect((await (await authenticator()('register',cookie))()).status).toBe(200);
  expect((await issue()).status).toBe(403);
  expect((await request(app,'/access/cli','',{secret:new URL(pending.url).hash.slice(1)})).status).toBe(403);
});

it('blocks pending CLI credentials and browser links after removal',async()=>{
  const {claim} = await terminal();
  const {accessToken} = JSON.parse((await claim()).text);
  const {url} = JSON.parse((await request(app,'/cli/web-link','',{},null,accessToken)).text);
  await manageAccount('remove-user',guest);
  expect((await claim()).status).toBe(403);
  expect((await request(app,'/access/cli','',{secret:new URL(url).hash.slice(1)})).status).toBe(403);
});

it('keeps CLI advertising opt-in and the browser button free of the secret',async()=>{
  const make = async()=>JSON.parse((await request(app,spec+'/invite',ownerCookie,{email:guest,participantName:'Guest'})).text);
  expect((await make()).cliJoin).toBeUndefined();
  vi.stubEnv('RIFF_CLI_JOIN_ADVERTISE','1');
  const {cliJoin,inviteUrl} = await make();
  expect(cliJoin.message).toContain("npx -y getriff@latest join '<link>'");
  const url = new URL(inviteUrl);
  const page = await request(app,url.pathname);
  expect(page.text).toContain('id="copy-join"');
  expect(page.text).not.toContain(url.hash.slice(1));
});

it('refuses CLI enrollment when disabled, expired, cookie-authenticated, non-owner-issued or aimed at the owner',async()=>{
  const t = await terminal();
  expect((await request(app,'/cli/join',ownerCookie,t.body,null)).status).toBe(403);
  vi.stubEnv('RIFF_INVITE_PASSKEYS','0');
  expect((await t.claim()).status).toBe(404);
  expect((await t.view()).status).toBe(404);
  vi.stubEnv('RIFF_INVITE_PASSKEYS','1');
  const user = await createUser({email:'member-'+guest,displayName:'Member'});
  const cookie = 'riff_session='+await signSession(user);
  const other = await makeSpec(cookie);
  expect((await (await terminal(invite(admin,cookie,other))).claim()).status).toBe(403);
  const {secret} = await invite('new-'+guest,cookie,other);
  expect((await t.claim({secret})).status).toBe(403);
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(Date.now()+49*3600_000);
  expect((await t.claim()).status).toBe(403);
  expect(await findUserByEmail(guest)).toBeNull();
});

it('rejects expired web links and CLI retries after device revocation or SSH recovery',async()=>{
  for (const reset of [false,true]) {
    const email = (reset?'reset-':'revoke-')+guest;
    const t = await terminal(invite(email));
    const {deviceId,accessToken} = JSON.parse((await t.claim()).text);
    const issue = async()=>new URL(JSON.parse((await request(app,'/cli/web-link','',{},null,accessToken)).text).url).hash.slice(1);
    const secret = await issue();
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(Date.now()+61_000);
    expect((await request(app,'/access/cli','',{secret})).status).toBe(403);
    vi.useRealTimers();
    const active = await issue();
    if (reset) {
      const url = await manageAccount('recover-user',email);
      expect((await request(app,'/access/recover','',{secret:new URL(url).hash.slice(1)})).status).toBe(200);
    } else await revokeDevice(deviceId);
    expect((await t.claim()).status).toBe(403);
    expect((await request(app,'/access/cli','',{secret:active})).status).toBe(403);
  }
});

it('finishes an interrupted strict insert only with the original refresh token',async()=>{
  const {claim,view,join,body} = await terminal();
  vi.spyOn(devices,'finishJoinDevice').mockRejectedValueOnce(Error('interrupted'));
  expect((await claim()).status).toBe(403);
  const account = await findUserByEmail(guest);
  expect(account?.cliJoin?.completedAt).toBeUndefined();
  expect(account?.cliJoin?.initialTokenHash).toBe(sha(body.refreshToken).toString('hex'));
  expect(JSON.stringify(account)).not.toContain(body.refreshToken);
  expect((await view()).status).toBe(410);
  expect((await join()).status).toBe(403);
  expect((await claim({refreshToken:devices.generateRefreshToken()})).status).toBe(403);
  expect((await claim()).status).toBe(200);
  expect(await devices.listUserDevices(account!.userId)).toHaveLength(1);
});
