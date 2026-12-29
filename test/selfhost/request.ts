import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { once } from 'node:events';
import type { createApp } from '../../src/index.js';

// Drive the actual Express middleware chain without binding a TCP port.
export const origin = 'https://riff.example.com';
export async function request(app: ReturnType<typeof createApp>, url: string, cookie = '', body?: object, from:string|null = origin, bearer?:string) {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  const data = body ? JSON.stringify(body) : '';
  req.url = url;
  req.method = body ? 'POST' : 'GET';
  req.headers = {host:'riff.example.com', ...(from !== null && {origin:from}), ...(cookie && {cookie}), ...(bearer && {authorization:'Bearer '+bearer}), 'content-type':'application/json','content-length':String(Buffer.byteLength(data))};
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
