#!/usr/bin/env node
// Create a Riff server in your own DigitalOcean account, from your own computer.
//
//   node selfhost/launch.mjs             create a server (rerun to resume)
//   node selfhost/launch.mjs --destroy   delete it and everything created with it
//
//   --name NAME     which server, if you run several (default: riff)
//   --domain NAME   your own domain (default: a free <ip>.sslip.io address)
//   --region SLUG   default nyc3        --size SLUG   default s-1vcpu-1gb
//   --context NAME  use an authenticated doctl context instead of entering a token
//   --install prebuilt|source  skip the install question
//   --owner        approve a browser over SSH (default)
//   --provider-first  configure Google before signing in
//   --login        reopen the owner browser session over SSH
//   --status       check an existing installation over SSH
//   --tag TAG       extra DigitalOcean tag for the droplet
//
// Your DigitalOcean token is read from DIGITALOCEAN_TOKEN or asked for, sent
// only to DigitalOcean, and never saved. Your Google secret goes straight to
// your server over SSH. Nothing is sent to Riff's authors.
import { cloudConfig, readRelease, releaseInfo } from './release.mjs';
import { starter, withProxy } from './starter.mjs';
import { CloudError, doctlCloud } from './doctl.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = 'https://api.digitalocean.com/v2';
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

class Stop extends Error {}

// ---------- DigitalOcean ----------

export function digitalOcean(token, fetchFn = fetch) {
  async function call(method, route, body) {
    let res;
    try {
      res = await fetchFn(API + route, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Stop('Could not reach DigitalOcean. Run the same command again to resume.');
    }
    if (res.status === 404 && method === 'DELETE') return null;
    if (!res.ok) {
      const resource = route.split('?')[0].split('/')[1];
      const kind = resource === 'account' ? 'ssh_key' : resource.slice(0,-1);
      throw new CloudError(kind, {GET:'read', POST:'create', DELETE:'delete'}[method], res.status);
    }
    return res.status === 204 ? null : res.json().catch(() => { throw new Stop('Invalid DigitalOcean response.'); });
  }
  async function list(route, key) {
    const all = [];
    for (let page = 1; ; page++) {
      const data = await call('GET', `${route}${route.includes('?') ? '&' : '?'}per_page=200&page=${page}`);
      if (!Array.isArray(data?.[key])) throw new Stop('Incomplete DigitalOcean resource list.');
      all.push(...data[key]);
      if (!data.links?.pages?.next) return all;
    }
  }
  return {
    call,
    price: async slug => (await list('/sizes','sizes')).find(s => s.slug === slug)?.price_monthly,
    // Every resource is found by the install's unique tag, never by a guess.
    droplets: async tag => (await list(`/droplets?tag_name=${tag}`, 'droplets')).filter(d => d.tags?.includes(tag)),
    firewalls: async tag => (await list('/firewalls', 'firewalls')).filter(f => f.name === tag),
    tags: async tag => (await list('/tags', 'tags')).filter(t => t.name === tag),
    keys: async tag => (await list('/account/keys', 'ssh_keys')).filter(k => k.name === tag),
  };
}

const anywhere = { addresses: ['0.0.0.0/0', '::/0'] };
const firewallRules = {
  inbound_rules: [
    ...['22', '80', '443'].map(ports => ({ protocol: 'tcp', ports, sources: anywhere })),
    { protocol: 'udp', ports: '443', sources: anywhere },
  ],
  outbound_rules: [
    { protocol: 'tcp', ports: 'all', destinations: anywhere },
    { protocol: 'udp', ports: 'all', destinations: anywhere },
    { protocol: 'icmp', destinations: anywhere },
  ],
};

/** Create whatever is missing, so an interrupted run can simply be repeated. */
export async function ensureDroplet(cloud, { tag, name, region, size, extraTag, publicKey, userData, log, sleep }) {
  await cloud.call('POST', '/tags', { name: tag });
  let [key] = await cloud.keys(tag);
  key ??= (await cloud.call('POST', '/account/keys', { name: tag, public_key: publicKey })).ssh_key;
  // The firewall exists before the droplet, so it is never exposed.
  if (!(await cloud.firewalls(tag)).length) await cloud.call('POST', '/firewalls', { name: tag, tags: [tag], ...firewallRules });
  let [droplet] = await cloud.droplets(tag);
  if (!droplet) {
    log('Creating the droplet...');
    droplet = (await cloud.call('POST', '/droplets', {
      name, region, size, image: 'ubuntu-24-04-x64', ssh_keys: [key.id],
      user_data: userData, tags: extraTag ? [tag, extraTag] : [tag],
    })).droplet;
  }
  for (let i = 0; i < 60; i++) {
    const ip = droplet.networks?.v4?.find(n => n.type === 'public')?.ip_address;
    if (droplet.status === 'active' && ip) return ip;
    await sleep(5000);
    droplet = (await cloud.call('GET', `/droplets/${droplet.id}`)).droplet;
  }
  throw new Stop('The droplet did not start within five minutes. Run the same command again to resume.');
}

async function destroyAll(cloud, state, sleep, log, again) {
  const { tag } = state;
  let complete = true;
  const reason = err => err instanceof CloudError || err instanceof Stop ? err.message : 'Cloud request failed.';
  async function remove(kind, list, route, protectedByDroplet = false) {
    const expected = kind === 'droplet' ? state.name : tag;
    try {
      const items = await list(tag);
      if (!items.length) {
        log('Already gone: ' + kind + ' ' + expected);
        return true;
      }
      if (protectedByDroplet) {
        log('Remaining: ' + kind + ' ' + expected + ' (kept to protect and locate the droplet).');
        return false;
      }
      const errors = new Map();
      for (const item of items) {
        try {
          await cloud.call('DELETE', route + (item.id ?? item.name));
        } catch (err) {
          errors.set(item, reason(err));
        }
      }
      let remaining = await list(tag);
      for (let i = 0; remaining.length && !errors.size && i < (kind === 'droplet' ? 24 : 3); i++) {
        await sleep(5000);
        remaining = await list(tag);
      }
      for (const item of items) {
        const present = remaining.some(r => (r.id ?? r.name) === (item.id ?? item.name));
        log(present ? `Remaining: ${kind} ${item.name}. ${errors.get(item) ?? 'Deletion still pending.'}`
          : `Deleted: ${kind} ${item.name}`);
      }
      if (!remaining.length) return true;
    } catch (err) {
      log(`Unknown: ${kind} ${expected}. ${reason(err)}`);
    }
    complete = false;
    return false;
  }
  const gone = await remove('droplet', cloud.droplets, '/droplets/');
  log(gone ? 'The billable droplet is gone.' : 'The droplet may still be billed.');
  await remove('firewall', cloud.firewalls, '/firewalls/', !gone);
  await remove('SSH key', cloud.keys, '/account/keys/');
  await remove('tag', cloud.tags, '/tags/', !gone);
  if (!complete) throw new Stop(`Local state kept. Resolve the error and run ${again} --destroy again to finish cleanup.`);
}

// ---------- This computer ----------

function run(command, args, { input, quiet } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', quiet ? 'ignore' : 'inherit', quiet ? 'ignore' : 'inherit'] });
    child.on('error', err => reject(new Stop(err.code === 'ENOENT' ? `${command} is not installed on this computer.` : err.message)));
    child.on('close', code => resolve(code ?? 1));
    child.stdin.on('error', () => {}); // the far end may close first
    child.stdin.end(input ?? '');
  });
}

function terminal() {
  let hidden = false;
  const output = new Writable({ write(chunk, _enc, done) { if (!hidden) process.stdout.write(chunk); done(); } });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  rl.on('SIGINT', () => { console.log('\nStopped. Run the same command again to resume, or add --destroy to delete everything.'); process.exit(130); });
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(question, { secret } = {}) {
      process.stdout.write(`${question}: `);
      hidden = !!secret;
      const { value, done } = await lines.next();
      hidden = false;
      if (secret) process.stdout.write('\n');
      if (done) throw new Stop('No input.');
      return value.trim();
    },
    close: () => rl.close(),
  };
}

function portIsClosed(host, port) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port, timeout: 5000 });
    socket.on('connect', () => { socket.destroy(); resolve(false); });
    socket.on('timeout', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(true));
  });
}

/** What the server cannot check about itself: how it looks from the internet. */
export async function outsideChecks(domain, ip, { fetchFn = fetch, closed = portIsClosed } = {}) {
  const status = async (url, options) => (await fetchFn(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000), ...options })).status;
  const checks = [
    ['HTTPS works from this computer', async () => (await status(`https://${domain}/api/health`)) === 200],
    ['Plain HTTP redirects to HTTPS', async () => [301, 308].includes(await status(`http://${domain}/`))],
    ['The API refuses requests without a login', async () => (await status(`https://${domain}/api/dm/inbox`)) === 401],
    ['Strangers cannot sign up', async () => (await status(`https://${domain}/signup/start`)) === 404],
    ['Riff is not reachable except through HTTPS', () => closed(ip, 3100)],
  ];
  const results = [];
  for (const [label, check] of checks) results.push({ label, ok: await check().catch(() => false) });
  return results;
}

// Keep the bearer URL off command lines, terminal output and HTTP requests.
// The browser strips its fragment before redeeming it with a same-origin POST.
export async function openOwner(domain, mode, ssh, {runFn, fetchFn, sleep, log = console.log, manualSSH = '', platform = process.platform}) {
  if (!DOMAIN_RE.test(domain)) throw new Stop('Invalid saved domain.');
  const secret = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(secret).digest('hex');
  const command = mode === 'login' ? 'riff owner-login' : 'riff enroll-owner';
  if (await ssh(command + ' --stdin', {input: digest + '\n'})) {
    throw new Stop('SSH did not approve sign-in. Use --login if enrollment was already completed.');
  }
  const url = `https://${domain}/setup/owner#${secret}`;
  const opened = platform === 'darwin'
    ? runFn('osascript', ['-'], {quiet:true, input:`open location "${url}"\n`})
    : runFn('python3', ['-c', 'import sys; from gi.repository import Gio; Gio.AppInfo.launch_default_for_uri(sys.stdin.read(), None)'], {quiet:true, input:url});
  if (await opened.catch(() => 1)) {
    log(`Browser unavailable. In another private terminal run the following command and open the link it prints. Waiting up to three minutes.\n  ${manualSSH}sudo ${command}`);
  }
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const response = await fetchFn(`https://${domain}/setup/owner/status`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({digest}),
      redirect:'error', signal:AbortSignal.timeout(5000),
    }).catch(() => null);
    if (response?.status === 204) return;
    if (response && response.status !== 202) break;
    await sleep(1000);
  }
  throw new Stop(`Browser sign-in was not confirmed. Check your browser or run sudo ${command} over SSH.`);
}

// ---------- The two commands ----------

export async function main(argv, deps = {}) {
  const {
    env = process.env, home = os.homedir(), log = console.log, fetchFn = fetch, runFn = run,
    lookup = resolve4, closed = portIsClosed, sleep = ms => new Promise(r => setTimeout(r, ms)), prompt = terminal(),
  } = deps;
  const { values: opt } = parseArgs({
    args: argv,
    options: {
      install: { type:'string' }, name: { type: 'string', default: 'riff' }, domain: { type: 'string' },
      region: { type: 'string', default: 'nyc3' }, size: { type: 'string', default: 's-1vcpu-1gb' },
      login: { type: 'boolean' }, context: { type: 'string' }, owner: { type: 'boolean' }, 'provider-first': { type: 'boolean' }, status: { type: 'boolean' },
      tag: { type: 'string' }, destroy: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
    },
  });
  const required = async (question, options, valid = v => v !== '') => {
    for (;;) {
      const value = await prompt.ask(question, options);
      // The server's settings file does not accept these characters.
      if (valid(value) && !/['"\\]/.test(value)) return value;
      log('  That does not look right. Try again.');
    }
  };

  let startUpdates;
  try {
    if (opt.help) {
      const source = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
      log(source.slice(0, source.findIndex(l => !l.startsWith('//'))).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
      return 0;
    }
    if (!/^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/.test(opt.name)) throw new Stop('--name may contain only lowercase letters, digits and dashes.');
    if (opt.domain && !DOMAIN_RE.test(opt.domain)) throw new Stop('--domain must be a plain name such as riff.example.com.');

    const dir = path.join(home, '.riff-selfhost', opt.name);
    const stateFile = path.join(dir, 'state.json');
    const keyFile = path.join(dir, 'id_ed25519');
    const knownHosts = path.join(dir, 'known_hosts');
    let state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
    const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
    const packaged = fs.existsSync(path.join(HERE, 'package.json'));
    const command = packaged ? 'npx create-riff-server@' + JSON.parse(fs.readFileSync(path.join(HERE,'package.json'),'utf8')).version : 'node selfhost/launch.mjs';
    const again = `${command}${opt.name === 'riff' ? '' : ` --name ${opt.name}`}`;

    const manualSSH = () => `ssh -t -i "${keyFile}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${knownHosts}" root@${state.ip} `;
    if (opt.destroy && !state) throw new Stop(`No server named "${opt.name}" was created from this computer.`);
    if (opt.login) {
      if (!state?.owner || !state?.ip || opt.status || opt.destroy || opt.domain || opt.owner) {
        throw new Stop('Use --login with the name of an existing owner installation.');
      }
      const ssh = (cmd, options) => runFn('ssh', ['-i',keyFile,'-o','IdentitiesOnly=yes','-o','BatchMode=yes',
        '-o','StrictHostKeyChecking=yes','-o',`UserKnownHostsFile="${knownHosts}"`,`root@${state.ip}`,cmd],options);
      await openOwner(state.domain, 'login', ssh, {runFn, fetchFn, sleep, log, manualSSH:manualSSH()});
      log(`Signed in to https://${state.domain}. Reopen your spec link in this browser.`);
      return 0;
    }
    if (opt.status) {
      if (opt.destroy || !state?.ip) throw new Stop('Choose an existing installation with --name and use --status alone.');
      return runFn('ssh', ['-i', keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile="${knownHosts}"`, `root@${state.ip}`, 'riff status && riff doctor']);
    }
    if (opt.owner && opt['provider-first']) throw new Stop('Choose either --owner or --provider-first.');
    if (!opt.destroy && state && opt.owner && !state.owner) throw new Stop('Use --owner only on a new installation.');
    let release;
    if (!state) {
      try { release = deps.release === undefined ? readRelease() : releaseInfo(deps.release); }
      catch { throw new Stop('Invalid selfhost/release.json. Check the installer before continuing.'); }
      if (opt.install !== undefined && !['source','prebuilt'].includes(opt.install)) throw new Stop('Use --install prebuilt or --install source.');
      if (!release && opt.install === 'prebuilt') throw new Stop('No release is available. Use --install source.');
    } else if (opt.install && opt.install !== state.install?.mode) {
      throw new Stop('Resume without --install. Use sudo riff switch on an installed server.');
    }
    const context = opt.context || state?.context;
    if (context && !/^[a-zA-Z0-9._-]+$/.test(context)) throw new Stop('Invalid context.');
    if (state?.context && context !== state.context) throw new Stop('Use the original cloud context.');
    if (!state) {
      log('Riff needs a small computer that stays on so your team can reach it. We rent one from DigitalOcean, a hosting company, in your own account.');
      const estimate = opt.size === 's-1vcpu-2gb' ? 'The selected 2 GB server costs approximately USD 12/month'
        : 'The default 1 GB server costs approximately USD 6/month';
      log(`You need a DigitalOcean account with a payment method. ${estimate} until you delete it, before taxes and extras.`);
      log('We will check the live price for ' + opt.size + ' before you approve. Invite teammates with private spec links and passkeys. Google and GitHub are optional.');
    }
    const offer = async (label, url) => {
      log(url);
      if (/^y(es)?$/i.test(await prompt.ask('Open the ' + label + ' page? (y/n)'))) {
        if (await runFn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {quiet:true}).catch(() => 1)) {
          log('Open the link above in your browser.');
        }
      }
    };
    const needsToken = !context && !env.DIGITALOCEAN_TOKEN;
    if (needsToken) {
      if (!state) await offer('DigitalOcean signup', 'https://cloud.digitalocean.com/registrations/new');
      log('DigitalOcean token → Custom Scopes. Tick create, read and delete for each of droplet, firewall, ssh_key and tag.');
      for (const resource of ['droplet', 'firewall', 'ssh_key', 'tag']) {
        log(`  ${resource}:create   ${resource}:read   ${resource}:delete`);
      }
      log('DigitalOcean adds required read scopes automatically. Scopes cannot be edited later. Create a new short-lived token if any are missing.');
      await offer('token', 'https://cloud.digitalocean.com/account/api/tokens');
    }
    const token = context ? null : env.DIGITALOCEAN_TOKEN || await required('DigitalOcean token (hidden)', { secret: true });
    const cloud = context ? doctlCloud(context, deps.exec) : digitalOcean(token, fetchFn);

    if (opt.destroy) {
      log(`This permanently deletes the installation "${opt.name}" (${state.ip ?? state.tag}) with ALL its messages, specs and backups.`);
      if ((await prompt.ask(`Type "${opt.name}" to delete it`)) !== opt.name) throw new Stop('Nothing was deleted.');
      await destroyAll(cloud, {...state, name:opt.name}, sleep, log, again);
      for (const file of [keyFile, `${keyFile}.pub`, knownHosts, `${knownHosts}.old`, stateFile]) fs.rmSync(file, { force: true });
      fs.rmdirSync(dir);
      log('Deleted.');
      if (!/\.sslip\.io$/.test(state.domain ?? '.sslip.io')) log(`Remove the DNS record for ${state.domain} too.`);
      log('Revoke any setup token and delete any OAuth client you no longer need.');
      return 0;
    }

    const tag = state?.tag ?? `riff-selfhost-${randomBytes(6).toString('hex')}`;
    await Promise.all([cloud.tags(tag), cloud.droplets(tag), cloud.keys(tag), cloud.firewalls(tag)]);
    log('Read access checked. Create and delete permissions have not been verified.');
    let started = Date.now();
    const progress = label => log(`[${Math.round((Date.now()-started)/1000)}s] ${label}`);
    if (state) {
      log(`Resuming "${opt.name}".`);
      if (opt.domain) state.domain = opt.domain;
    } else {
      log(`This creates one ${opt.size} droplet in ${opt.region}, a firewall and an SSH key in your DigitalOcean account.`);
      const price = await cloud.price(opt.size);
      if (Number.isFinite(price) && price > 0) log(`Droplet list price: USD ${price}/month before extras and taxes.`);
      else throw new Stop('Live price unavailable. Check the size and retry. Nothing was created.');
      log('DigitalOcean charges you for the droplet until you delete it: https://www.digitalocean.com/pricing/droplets');
      let mode = opt.install;
      if (!release) {
        log('Riff will build from source on your server. This takes a few minutes.');
        mode = 'source';
      } else if (!mode) {
        log('Prebuilt (faster) downloads the image GitHub built from this public code.');
        log('Build from source compiles Riff on your server and takes a few minutes longer.');
        mode = (await required('How to install Riff? [prebuilt] or source', {}, v => /^(prebuilt|source)?$/i.test(v))).toLowerCase() || 'prebuilt';
      }
      if (!/^y(es)?$/i.test(await prompt.ask('Continue? (y/n)'))) throw new Stop('Nothing was created.');
      started = Date.now();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Saved before anything is created, so --destroy can always find it.
      state = { install:{mode,release}, tag, domain: opt.domain, region: opt.region, size: opt.size, extraTag: opt.tag, owner: !opt['provider-first'], context };
    }
    save();
    if (!fs.existsSync(`${keyFile}.pub`)) {
      if (await runFn('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', state.tag, '-f', keyFile])) throw new Stop('Could not create an SSH key.');
    }

    state.ip = await ensureDroplet(cloud, {
      ...state, name: opt.name, log, sleep,
      publicKey: fs.readFileSync(`${keyFile}.pub`, 'utf8').trim(),
      userData: cloudConfig(fs.readFileSync(path.join(HERE, 'digitalocean.yaml'), 'utf8'), state.install, packaged),
    });
    state.domain ??= `${state.ip.replaceAll('.', '-')}.sslip.io`;
    save();
    const { ip, domain } = state;

    progress('Cloud instance available');
    const sshArgs = ['-i', keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15',
      '-o', `UserKnownHostsFile="${knownHosts}"`, '-o', 'StrictHostKeyChecking=accept-new', `root@${ip}`];
    const ssh = (command, options) => runFn('ssh', [...sshArgs, command], options);

    log(`Droplet is up at ${ip}. Preparing it takes a few minutes...`);
    for (let i = 0; await ssh('true', { quiet: true }); i++) {
      if (i === 30) throw new Stop(`Could not connect to ${ip} over SSH. Run the same command again to resume.`);
      await sleep(10_000);
    }
    await ssh('cloud-init status --wait', { quiet: true });
    if (await ssh('test -x /usr/local/bin/riff', { quiet: true })) {
      throw new Stop(`The server did not finish preparing. Start over with: ${again} --destroy`);
    }

    // The timer also covers a disconnected launcher and manual cloud-init installs.
    startUpdates = async () => {
      const unit = 'riff-initial-upgrade.service';
      const start = `test -f /etc/systemd/system/${unit} && test ! -f /var/lib/riff-initial-upgrade.done || exit 42; `
        + `systemctl start --no-block ${unit}`;
      const code = await ssh(start, {quiet:true}).catch(() => 1);
      if (code !== 42) log((code ? 'Could not start updates immediately. The server timer will retry.' :
        'Ubuntu updates are still installing in the background.') + ' Check progress and reboot needs with sudo riff doctor.');
    };
    progress('Server preparation completed');
    const pointsHere = async () => (await lookup(domain).catch(() => [])).includes(ip);
    if (!(await pointsHere())) {
      log(`\nAdd this DNS record where you manage your domain:\n\n  ${domain}   A   ${ip}\n\nWaiting for it...`);
      for (let i = 0; !(await pointsHere()); i++) {
        if (i === 120) throw new Stop('The DNS record is still not visible. Add it, then run the same command again to resume.');
        await sleep(10_000);
      }
    }

    let ownerEmail;
    progress('DNS ready');
    if (state.owner) {
      if (await ssh("grep -q 'enroll-owner)' /usr/local/bin/riff", {quiet:true})) throw new Stop('This server release does not support owner setup.');
      const email = await required('Owner email', {}, v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v));
      ownerEmail = email.toLowerCase();
      const confirm = await required('Confirm owner email', {});
      if (email.toLowerCase() !== confirm.toLowerCase()) throw new Stop('Emails differ. Run again to resume.');
      if (await ssh('riff setup owner', {input: [domain,email,confirm,'','',''].join('\n')})) {
        throw new Stop('Owner setup failed. Check the installer version and rerun to resume.');
      }
    } else {
      log(`\nCreate a Google OAuth client: https://console.cloud.google.com/apis/credentials
    Application type:         Web application
    Authorized redirect URI:  https://${domain}/oauth/google/callback

  In a new Google project, fill in the consent screen first. While the app is in
  "Testing", only people you add as test users can sign in, including you.\n`);
      for (;;) {
        const email = await required('Your Google account email (the first user)', {}, v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v));
        const clientId = await required('Google client ID', {}, v => /^\S+\.apps\.googleusercontent\.com$/.test(v));
        const secret = await required('Google client secret (hidden)', { secret: true });
        // The answers `riff setup` asks for, in order; the last two are the
        // optional email domain and Resend key. Sent over stdin, so the secret
        // never appears in a process list.
        const answers = [domain, email, clientId, secret, '', ''];
        if ((await ssh('riff setup', { input: answers.join('\n') + '\n' })) === 0) break;
        log('\nSetup did not pass every check; see above.');
        if (!/^y(es)?$/i.test(await prompt.ask('Enter the Google details again? (y/n)'))) {
          throw new Stop(`Run the same command again to resume, or add --destroy to delete everything.`);
        }
      }

    }
    if (state.install?.mode === 'prebuilt') {
      const pinStatus = await ssh('test -f /etc/riff-image', {quiet:true});
      if (pinStatus === 0 || pinStatus === 1) state.installedMode = pinStatus === 0 ? 'prebuilt' : 'source';
    } else {
      state.installedMode = 'source';
    }
    save();
    progress('Setup and server checks completed');
    log('\nChecking from this computer');
    const results = await outsideChecks(domain, ip, { fetchFn, closed });
    for (const r of results) log(`  ${r.ok ? 'ok   ' : 'FAIL '} ${r.label}`);
    if (results.some(r => !r.ok)) throw new Stop('The server is running but failed a check from outside. Do not use it until this is fixed.');

    progress('External checks passed');
    if (state.owner) {
      log('Opening your browser and waiting for owner sign-in…');
      await openOwner(domain, 'enroll', ssh, {runFn, fetchFn, sleep, log, manualSSH:manualSSH()});
      progress('Owner signed in');
      log(`For future browser sign-ins use ${again} --login`);
    }
    log(`
Your Riff server is ready: https://${domain}

  Connect an agent:  npx getriff login ${domain}
  Manage it:         ssh -i "${keyFile}" -o UserKnownHostsFile="${knownHosts}" root@${ip} riff help
  Delete it:         ${again} --destroy

Keep ${dir}: it holds the only key to the server.
${context ? 'Cloud context: ' + context : 'Revoke the DigitalOcean token now if you made it just for this.'}`);
    // Provisioning and owner sign-in succeeded. Optional local steps cannot
    // take the operating instructions away, even on Ctrl-C or an npx error.
    if (state.owner && /^y(es)?$/i.test(await prompt.ask('Connect your local agents now? (y/n)'))) {
      let stage = 'Agent login';
      try {
        if (await runFn('npx', ['-y', 'getriff@1.2.0', 'login', domain])) throw new Stop(`Retry with npx getriff login ${domain}`);
        stage = 'Starter setup';
        const title = (await prompt.ask('Create a private starter spec? Enter a title, or press Enter to skip')).trim();
        if (title.length > 200) throw new Stop('Title too long. Create the spec in your agent instead.');
        const question = title ? await prompt.ask("What do you want your team's view on? (Enter to skip)") : '';
        const id = await (deps.withProxy ?? withProxy)(domain, call => starter(call, title, ownerEmail, question, log));
        progress('The local MCP proxy can list specs. Restart your agent if it has not discovered this server.');
        if (id) log(`Open your spec: https://${domain}/#/spec/${encodeURIComponent(id)}`);
      } catch (err) {
        const hint = err instanceof Stop ? err.message : stage === 'Agent login'
          ? `Retry with npx getriff login ${domain}` : 'Check your spec list before retrying in your agent.';
        log(`${stage} failed. The server is still running. ${hint}`);
        return 1;
      }
    }
    if (!state.owner && process.stdout.isTTY) await runFn(process.platform === 'darwin' ? 'open' : 'xdg-open', [`https://${domain}`], { quiet: true }).catch(() => {});
    return 0;
  } catch (err) {
    if (!(err instanceof Stop || err instanceof CloudError)) throw err;
    log(`\n${err.message}`);
    return 1;
  } finally {
    prompt.close?.();
    await startUpdates?.();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2)).catch(err => { console.error(err.message); return 1; });
}
