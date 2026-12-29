import { stripVTControlCharacters } from 'node:util';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Only one request is outstanding at a time. MCP stdio uses one JSON-RPC
// message per line. Keep this small client usable from a source checkout.
export async function withProxy(domain, work) {
  // The short-lived installer never needs the editor's background DM poll.
  const env = { RIFF_POLL_INTERVAL:'0' };
  for (const key of ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn('npx', ['-y', 'getriff@1.1.12', 'proxy', 'https://' + domain], {
    env, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  let nextId = 0;
  let pending;
  function fail() {
    pending?.reject(new Error('The Riff proxy stopped responding.'));
  }
  child.once('error', fail);
  child.stdin.on('error', fail);
  lines.once('close', fail);
  lines.once('error', fail);
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { fail(); return; }
    if (!pending || message.id !== pending.id || message.method) return;
    if (message.error || !message.result) fail();
    else pending.resolve(message.result);
  });
  function send(message) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n');
  }
  async function request(method, params) {
    if (child.exitCode !== null || !child.stdin.writable) throw new Error('Proxy disconnected.');
    const id = ++nextId;
    const timer = setTimeout(fail, 60_000);
    try {
      return await new Promise((resolve, reject) => {
        pending = {id, resolve, reject};
        send({id, method, params});
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  try {
    const init = await request('initialize', {
      protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'riff-installer', version:'1'},
    });
    if (init.protocolVersion !== '2025-03-26' || !init.capabilities?.tools) {
      throw new Error('Incompatible Riff proxy.');
    }
    send({method:'notifications/initialized'});
    return await work(async (name, args = {}) => {
      const result = await request('tools/call', {name, arguments:args});
      if (result.isError || !result.content?.[0]?.text) throw new Error(`Riff tool failed: ${name}`);
      return JSON.parse(result.content[0].text);
    });
  } finally {
    child.stdin.end();
    lines.close();
    if (child.exitCode === null) child.kill();
  }
}

// Keep the decision on one line and within open_discussion's topic limit.
function cleanQuestion(value) {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim().slice(0, 500).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

export async function starter(call, title, owner, question = '', log = console.warn) {
  const { specs } = await call('list_specs');
  if (!title) return;
  const description = 'A private starting point for our first decision.';
  const prior = specs.find(s => s.createdByEmail === owner && s.title === title && s.description === description);
  // Never overwrite work on retry, including a shared or edited sample.
  if (prior) return prior.specId;
  const { specId, meta } = await call('create_spec', {title,description});
  if (!specId || meta.createdByEmail !== owner || meta.participants.length !== 1) throw new Error('Unexpected owner or membership. Check the new spec before continuing.');
  const decision = cleanQuestion(question);
  const content = '# ' + title + '\n\n## Decision\n' + (decision || 'What should we decide together?') + '\n\n## Options\n- First approach\n- Alternative\n\n## Next step\nInvite a teammate to challenge one assumption.';
  await call('upload_spec', {content,expectedVersion:0,message:'Start the discussion'});
  const read = await call('get_spec');
  if (read.meta?.specId !== specId || read.content !== content) throw new Error('Could not verify the first spec.');
  if (decision) {
    try {
      const { discussion } = await call('open_discussion', {topic:decision, body:decision, heading:'## Decision'});
      if (discussion?.status !== 'open') throw new Error('Discussion not confirmed.');
    } catch {
      // A lost response can mean the discussion already exists. Never post twice.
      log('Your starter spec was saved, but Riff could not confirm that the discussion opened. Check the spec before posting the question again.');
    }
  }
  return specId;
}
