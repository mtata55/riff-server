import { describe, it, expect, beforeAll } from 'vitest';
import express from 'express';
import request from 'supertest';

// Minimal app that replicates just the /open/:specId route from index.ts
function createTestApp() {
  const app = express();

  app.get('/open/:specId', (req, res) => {
    const specId = Array.isArray(req.params.specId) ? req.params.specId[0] : req.params.specId;
    const host = req.get('host') || 'localhost:3100';
    const discId = req.query.d as string | undefined;
    const discSuffix = discId ? `/discussions/${discId}` : '';
    const deepLink = `riff://${host}/${specId}${discId ? `?d=${discId}` : ''}`;
    const browserUrl = `${req.protocol}://${host}/#/spec/${specId}${discSuffix}`;
    res.setHeader('Content-Type', 'text/html');
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Opening in Claude Code…</title>
<meta http-equiv="refresh" content="2;url=${browserUrl}">
<script>window.location=${JSON.stringify(deepLink)}</script>
</head><body style="font-family:system-ui;text-align:center;padding:60px">
<h2>Opening in Claude Code…</h2>
<p>If nothing happens, <a href="${browserUrl}">view in browser</a> instead.</p>
<p style="color:#888;font-size:13px">Or paste in terminal: <code>claude "/spec ${browserUrl}"</code></p>
</body></html>`);
  });

  return app;
}

describe('/open/:specId deeplink route', () => {
  let app: ReturnType<typeof express>;

  beforeAll(() => {
    app = createTestApp();
  });

  it('returns HTML with correct riff:// scheme URL', async () => {
    const res = await request(app).get('/open/some-spec-id');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('riff://');
    expect(res.text).toMatch(/riff:\/\/[^/]+\/some-spec-id/);
  });

  it('returns HTML with correct browser fallback URL', async () => {
    const res = await request(app).get('/open/some-spec-id');

    expect(res.text).toContain('/#/spec/some-spec-id');
    expect(res.text).toContain('view in browser');
  });

  it('includes discussion param in both URLs when provided', async () => {
    const res = await request(app).get('/open/some-spec-id?d=disc-abc123');

    expect(res.status).toBe(200);
    // Deep link includes ?d= param
    expect(res.text).toMatch(/riff:\/\/[^/]+\/some-spec-id\?d=disc-abc123/);
    // Browser URL includes /discussions/ path
    expect(res.text).toContain('/#/spec/some-spec-id/discussions/disc-abc123');
  });

  it('has Content-Type text/html', async () => {
    const res = await request(app).get('/open/some-spec-id');
    expect(res.headers['content-type']).toMatch(/text\/html/);
  });

  it('has meta refresh fallback pointing to browser URL', async () => {
    const res = await request(app).get('/open/some-spec-id');
    expect(res.text).toMatch(/meta http-equiv="refresh" content="2;url=http:\/\/[^#]+#\/spec\/some-spec-id"/);
  });

  it('omits discussion path when no d param', async () => {
    const res = await request(app).get('/open/some-spec-id');
    expect(res.text).not.toContain('/discussions/');
    expect(res.text).not.toContain('?d=');
  });
});
