import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { agentCommand, watchAgent } from '../../public/agent-setup.js';

const host = 'team.example.com:8443';
const command = 'npx -y getriff@latest login ' + host;
const email = 'member@example.com';

afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals();});

it('offers the command only when there are no active devices',()=>{
  const now = Date.now();
  const active = {expiresAt:new Date(now+60_000).toISOString(),revokedAt:null};
  const expired = {...active,expiresAt:new Date(now).toISOString()};
  const revoked = {...active,revokedAt:new Date(now).toISOString()};
  expect(agentCommand([],host,now)).toBe(command);
  expect(agentCommand([expired,revoked],host,now)).toBe(command);
  expect(agentCommand([expired,active,revoked],host,now)).toBe('');
  expect(agentCommand(undefined,host,now)).toBe('');
});

it('rechecks after login, persists dismissal across pages and keeps users separate',async()=>{
  vi.useFakeTimers();
  const events = new EventTarget();
  const storage = new Map<string,string>();
  vi.stubGlobal('window',events);
  vi.stubGlobal('document',{hidden:false});
  vi.stubGlobal('location',{host});
  vi.stubGlobal('localStorage',{getItem:storage.get.bind(storage),setItem:storage.set.bind(storage)});
  const api = vi.fn().mockResolvedValue({devices:[]});
  const show = vi.fn();
  const first = watchAgent(email,api,show);
  await vi.advanceTimersByTimeAsync(0);
  expect(api).toHaveBeenCalledWith('GET','/account/devices');
  expect(show).toHaveBeenLastCalledWith(command);
  api.mockResolvedValueOnce({devices:[{expiresAt:new Date(Date.now()+60_000).toISOString()}]});
  events.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(0);
  expect(show).toHaveBeenLastCalledWith('');
  await vi.advanceTimersByTimeAsync(30000);
  expect(show).toHaveBeenLastCalledWith(command);
  first.dismiss();
  expect(show).toHaveBeenLastCalledWith('');
  api.mockClear();
  watchAgent(email,api,show).stop();
  events.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(30000);
  expect(api).not.toHaveBeenCalled();
  const other = watchAgent('other@example.com',api,show);
  await vi.advanceTimersByTimeAsync(0);
  expect(show).toHaveBeenLastCalledWith(command);
  other.stop();
});

it('gates spec and home setup on self-host passkeys and copies the displayed command',()=>{
  const app = readFileSync(new URL('../../public/app.js',import.meta.url),'utf8');
  expect(app).toContain('_authConfig?.passkeys && html`<${AgentSetup} email=${ownerEmail}');
  expect(app).toContain('_authConfig?.passkeys ? html`<${AgentSetup} email=${user.email}');
  expect(app).toContain('navigator.clipboard.writeText(command)');
  expect(app).toContain('List my Riff specs');
  expect(app.slice(app.indexOf('function PasskeyButton'),app.indexOf('function AgentSetup'))).not.toContain('alert(');
});
