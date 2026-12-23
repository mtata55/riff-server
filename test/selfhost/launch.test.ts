/** The launcher against a fake DigitalOcean and a fake ssh. No network. */
import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain JavaScript, outside the TypeScript build
import { main, outsideChecks } from '../../selfhost/launch.mjs';

const TOKEN = 'dop_v1_secret_token';
const SECRET = 'GOCSPX-google$ecret';
const ID = '123.apps.googleusercontent.com';

function fakeCloud() {
  // Things that already exist in the account and must survive everything.
  const db: any = {
    droplets: [{ id: 1, name: 'production', status: 'active', tags: ['web'], networks: { v4: [] } }],
    firewalls: [{ id: 'fw-1', name: 'production' }], keys: [{ id: 1, name: 'laptop' }], tags: ['web'],
  };
  const calls: string[] = [];
  let next = 100;
  let failOn = '';
  const reply = (body: any, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
  const fetchFn = async (input: string, init: any = {}) => {
    const url = new URL(input);
    if (url.host !== 'api.digitalocean.com') {
      if (url.protocol === 'http:') return reply({}, 308);
      return reply({}, ({ '/api/health': 200, '/api/dm/inbox': 401 } as any)[url.pathname] ?? 404);
    }
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const route = url.pathname.replace('/v2', '');
    const call = `${init.method} ${route}`;
    calls.push(call);
    if (failOn === call) { failOn = ''; throw new Error('timeout'); }
    const body = init.body && JSON.parse(init.body);
    const page = { links: {} };
    if (call === 'POST /tags') { if (!db.tags.includes(body.name)) db.tags.push(body.name); return reply({ tag: body }, 201); }
    if (call === 'GET /account/keys') return reply({ ssh_keys: db.keys, ...page });
    if (call === 'POST /account/keys') { const k = { id: next++, ...body }; db.keys.push(k); return reply({ ssh_key: k }, 201); }
    if (call === 'GET /firewalls') return reply({ firewalls: db.firewalls, ...page });
    if (call === 'POST /firewalls') { const f = { id: `fw-${next++}`, ...body }; db.firewalls.push(f); return reply({ firewall: f }, 202); }
    // Ignores tag_name on purpose: the launcher must check tags itself.
    if (call === 'GET /droplets') return reply({ droplets: db.droplets, ...page });
    if (call === 'POST /droplets') { const d = { id: next++, status: 'new', networks: { v4: [] }, ...body }; db.droplets.push(d); return reply({ droplet: d }, 202); }
    const [, kind, id] = route.match(/^\/(droplets|firewalls|account\/keys|tags)\/(.+)$/) ?? [];
    if (init.method === 'GET' && kind === 'droplets') {
      const d = db.droplets.find((x: any) => String(x.id) === id);
      Object.assign(d, { status: 'active', networks: { v4: [{ type: 'private', ip_address: '10.0.0.2' }, { type: 'public', ip_address: '203.0.113.7' }] } });
      return reply({ droplet: d });
    }
    if (init.method === 'DELETE') {
      if (kind === 'tags') db.tags = db.tags.filter((t: string) => t !== id);
      else { const k = kind === 'account/keys' ? 'keys' : kind!; db[k] = db[k].filter((x: any) => String(x.id) !== id); }
      return reply(null, 204);
    }
    throw new Error(`unexpected call ${call}`);
  };
  return { db, calls, fetchFn, failNext: (call: string) => { failOn = call; } };
}

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-launch-')); });

function launch(cloud: ReturnType<typeof fakeCloud>, args: string[], given: string[], over: any = {}) {
  const answers = [...given];
  const out: string[] = [];
  const commands: { line: string; input?: string }[] = [];
  const setupCodes = over.setupCodes ?? [];
  const done = main(args, {
    env: { DIGITALOCEAN_TOKEN: TOKEN }, home, fetchFn: cloud.fetchFn, sleep: async () => {}, closed: async () => true,
    log: (s: string) => out.push(s), lookup: async () => ['203.0.113.7'],
    prompt: { ask: async (q: string) => { out.push(q); if (!answers.length) throw new Error(`unexpected question: ${q}`); return answers.shift(); } },
    runFn: async (command: string, a: string[], o: any = {}) => {
      commands.push({ line: [command, ...a].join(' '), input: o.input });
      if (command === 'ssh-keygen') { const f = a.at(-1)!; fs.writeFileSync(f, 'PRIVATE', { mode: 0o600 }); fs.writeFileSync(`${f}.pub`, 'ssh-ed25519 AAAA riff\n'); }
      return a.at(-1) === 'riff setup' ? setupCodes.shift() ?? 0 : 0;
    }, ...over.deps,
  });
  return done.then((code: number) => ({ code, out: out.join('\n'), commands }));
}
const google = ['admin@example.com', ID, SECRET];
const originals = (db: any) => [db.droplets, db.firewalls, db.keys].map((l: any[]) => l.length);

describe('selfhost launcher', () => {
  it('creates a protected droplet and hands the settings to the installer', async () => {
    const cloud = fakeCloud();
    const { code, out, commands } = await launch(cloud, [], ['y', ...google]);
    expect(out).toContain('Your Riff server is ready: https://203-0-113-7.sslip.io');
    expect(code).toBe(0);

    const droplet = cloud.db.droplets[1];
    const [tag] = droplet.tags;
    expect(tag).toMatch(/^riff-selfhost-[0-9a-f]{12}$/);
    expect(cloud.calls.indexOf('POST /firewalls')).toBeLessThan(cloud.calls.indexOf('POST /droplets'));
    expect(cloud.db.firewalls[1]).toMatchObject({ name: tag, tags: [tag] });
    expect(cloud.db.firewalls[1].inbound_rules.map((r: any) => `${r.protocol}/${r.ports}`)).toEqual(['tcp/22', 'tcp/80', 'tcp/443', 'udp/443']);
    expect(droplet.ssh_keys).toEqual([cloud.db.keys[1].id]);

    const setup = commands.find(c => c.line.endsWith('riff setup'))!;
    expect(setup.input).toBe(`203-0-113-7.sslip.io\nadmin@example.com\n${ID}\n${SECRET}\n\n\n`);
    // Secrets: not in a command line, the droplet's user data, output or files.
    const saved = fs.readdirSync(path.join(home, '.riff-selfhost/riff')).map(f => fs.readFileSync(path.join(home, '.riff-selfhost/riff', f), 'utf8')).join();
    for (const place of [commands.map(c => c.line).join(), JSON.stringify(cloud.db), out, saved]) {
      expect(place).not.toContain(SECRET);
      expect(place).not.toContain(TOKEN);
    }
    expect(fs.statSync(path.join(home, '.riff-selfhost/riff')).mode & 0o777).toBe(0o700);
  });

  it('sends answers in the order the installer asks for them', () => {
    const script = fs.readFileSync(path.join(__dirname, '../../selfhost/riff'), 'utf8');
    expect([...script.matchAll(/^\s*(?:if .*then )?ask (\w+) "/gm)].map(m => m[1])).toEqual(['domain', 'email', 'client_id', 'client_secret', 'allowed', 'resend', 'from']);
  });

  it('creates nothing without a yes', async () => {
    const cloud = fakeCloud();
    expect((await launch(cloud, [], ['n'])).code).toBe(1);
    expect(cloud.calls).toEqual([]);
    expect(fs.existsSync(path.join(home, '.riff-selfhost'))).toBe(false);
  });

  it.each(['POST /tags', 'POST /account/keys', 'POST /firewalls', 'POST /droplets', 'GET /droplets/102'])('resumes after %s fails, without duplicates', async call => {
    const cloud = fakeCloud();
    cloud.failNext(call);
    expect((await launch(cloud, [], ['y'])).out).toContain('again to resume');
    expect((await launch(cloud, [], google)).code).toBe(0);
    expect(originals(cloud.db)).toEqual([2, 2, 2]);
  });

  it('asks for the Google details again when setup fails', async () => {
    const { code, commands } = await launch(fakeCloud(), [], ['y', 'admin@example.com', ID, 'wrong', 'y', ...google], { setupCodes: [1, 0] });
    expect(code).toBe(0);
    expect(commands.filter(c => c.line.endsWith('riff setup'))).toHaveLength(2);
  });

  it('waits for your own domain to point at the server', async () => {
    let tries = 0;
    const { code, out } = await launch(fakeCloud(), ['--domain', 'riff.example.com'], ['y', ...google], {
      deps: { lookup: async () => (++tries < 3 ? ['198.51.100.1'] : ['203.0.113.7']) },
    });
    expect(code).toBe(0);
    expect(out).toContain('riff.example.com   A   203.0.113.7');
  });

  it('does not report success when Riff is exposed directly', async () => {
    const { code, out } = await launch(fakeCloud(), [], ['y', ...google], { deps: { closed: async () => false } });
    expect(code).toBe(1);
    expect(out).toContain('FAIL  Riff is not reachable except through HTTPS');
    expect(out).not.toContain('is ready');
  });

  it('treats an unreachable server as failed checks', async () => {
    const results = await outsideChecks('x.example.com', '203.0.113.7', { fetchFn: async () => { throw new Error('down'); }, closed: async () => true });
    expect(results.filter((r: any) => r.ok)).toHaveLength(1);
  });

  it('--destroy removes only what it created', async () => {
    const cloud = fakeCloud();
    await launch(cloud, ['--tag', 'riff-test'], ['y', ...google]);
    expect(cloud.db.droplets[1].tags).toContain('riff-test');
    expect((await launch(cloud, ['--destroy'], ['nope'])).out).toContain('Nothing was deleted');
    expect(originals(cloud.db)).toEqual([2, 2, 2]);

    expect((await launch(cloud, ['--destroy'], ['riff'])).code).toBe(0);
    expect(cloud.db.droplets.map((d: any) => d.name)).toEqual(['production']);
    expect(cloud.db.firewalls.map((f: any) => f.name)).toEqual(['production']);
    expect(cloud.db.keys.map((k: any) => k.name)).toEqual(['laptop']);
    expect(cloud.db.tags).toEqual(['web']);
    expect(fs.existsSync(path.join(home, '.riff-selfhost/riff'))).toBe(false);
  });

  it('--destroy cleans up after a half-finished launch', async () => {
    const cloud = fakeCloud();
    cloud.failNext('POST /droplets');
    await launch(cloud, [], ['y']);
    expect((await launch(cloud, ['--destroy'], ['riff'])).code).toBe(0);
    expect(originals(cloud.db)).toEqual([1, 1, 1]);
  });

  it('--destroy refuses when there is no record of a server', async () => {
    const cloud = fakeCloud();
    expect((await launch(cloud, ['--destroy'], [])).out).toContain('No server named "riff"');
    expect(cloud.calls).toEqual([]);
  });
});
