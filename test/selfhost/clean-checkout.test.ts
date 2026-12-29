import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';

// Run Node outside Vitest's resolver. The child uses the real launcher and
// stdio client, with a local npx stand-in instead of downloading a package.
it.each([['',''], ['First plan',''], ['First plan','When should we start?']])(
  'runs --owner from a bare checkout, title "%s", question "%s"', (title,question) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-clean-'));
  for (const file of ['launch.mjs','doctl.mjs','starter.mjs','release.mjs','release.json','digitalocean.yaml']) {
    fs.copyFileSync(path.join(__dirname,'../../selfhost',file), path.join(cwd,file));
  }
  fs.writeFileSync(path.join(cwd,'npx'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
assert.equal(process.argv[4], 'proxy');
let content;
const meta = {specId:'plan',createdByEmail:'owner@example.com',participants:[{}]};
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  function send(result) { console.log(JSON.stringify({jsonrpc:'2.0',id,result})); }
  if (method === 'initialize') return send({protocolVersion:params.protocolVersion,capabilities:{tools:{}}});
  if (method === 'notifications/initialized') return;
  assert.equal(method,'tools/call');
  if (params.name === 'upload_spec') content = params.arguments.content;
  if (params.name === 'open_discussion') {
    assert.ok(content.includes(params.arguments.topic));
    require('node:fs').writeFileSync('posted',params.arguments.body);
  }
  const data = {open_discussion:{discussion:{status:'open'}},list_specs:{specs:[]},create_spec:{specId:'plan',meta},upload_spec:{},get_spec:{meta,content}};
  send({content:[{type:'text',text:JSON.stringify(data[params.name])}]});
});
`, {mode:0o700});
  const output = execFileSync(process.execPath, ['--input-type=module','-e', `
    import fs from 'node:fs';
    import {main} from './launch.mjs';
    const answers = ['y','owner@example.com','owner@example.com','y',process.env.TITLE,process.env.QUESTION];
    const ip = '203.0.113.7';
    process.exitCode = await main(['--owner'], {
      home:process.cwd(),release:{released:false},env:{DIGITALOCEAN_TOKEN:'fixture'},
      prompt:{ask:async () => answers.shift()},lookup:async () => [ip],closed:async () => true,
      runFn:async (command,args) => {
        if (command === 'ssh-keygen') fs.writeFileSync(args.at(-1)+'.pub','fixture');
        return 0;
      },
      fetchFn:async (url,init) => {
        const {hostname,pathname,protocol} = new URL(url);
        if (hostname !== 'api.digitalocean.com') {
          return {status:protocol === 'http:' ? 308 : ({
            '/api/health':200,'/api/dm/inbox':401,'/setup/owner/status':204,
          }[pathname] ?? 404)};
        }
        return Response.json({sizes:[{slug:'s-1vcpu-1gb',price_monthly:6}],tags:[],droplets:[],ssh_keys:[],firewalls:[],ssh_key:{id:1},droplet:{status:'active',networks:{v4:[{type:'public',ip_address:ip}]}}});
      },
    });
  `], {cwd, encoding:'utf8',timeout:5000,env:{HOME:cwd,TITLE:title,QUESTION:question,PATH:cwd+path.delimiter+process.env.PATH}});
  expect(fs.existsSync(path.join(cwd,'node_modules'))).toBe(false);
  expect(output).toContain('The local MCP proxy can list specs');
  expect(output.includes('Open your spec:')).toBe(Boolean(title));
  const posted = path.join(cwd,'posted');
  if (question) expect(fs.readFileSync(posted,'utf8')).toBe(question);
  else expect(fs.existsSync(posted)).toBe(false);
});

it('packages a release whose launcher carries the exact pair outside the checkout', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'riff-package-'));
  const commit = createHash('sha1').update('test build').digest('hex');
  const digest = 'sha256:'+createHash('sha256').update('test image').digest('hex');
  const version = '1.2.3';
  execFileSync(process.execPath,[path.join(__dirname,'../../selfhost/pack.mjs'),version,commit,
    'ghcr.io/mtata55/riff-server@'+digest],{cwd,env:{...process.env,npm_config_cache:cwd,npm_config_offline:'true',npm_config_loglevel:'silent'}});
  execFileSync('tar',['-xzf','create-riff-server-'+version+'.tgz'],{cwd});
  const output = execFileSync(process.execPath,['--input-type=module','-e',`
    import {readRelease,cloudConfig} from './release.mjs';
    import fs from 'node:fs';
    const template = fs.readFileSync('digitalocean.yaml','utf8');
    const release = readRelease();
    console.log(JSON.stringify({release,
      prebuilt:cloudConfig(template,{mode:'prebuilt',release},true),
      source:cloudConfig(template,{mode:'source',release},true)}));
  `],{cwd:path.join(cwd,'package'),encoding:'utf8'});
  const data = JSON.parse(output);
  expect(data.release).toEqual({version,commit,digest});
  expect(data.prebuilt).toContain(JSON.stringify(data.release));
  expect(data.source).toContain('checkout --detach '+commit);
  expect(data.source).not.toContain(digest);
});
