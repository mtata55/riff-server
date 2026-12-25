import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { beforeAll, afterAll } from 'vitest';
import { generateKeyPair, exportPKCS8, exportSPKI } from 'jose';

const tmpDir = path.join(os.tmpdir(), `spec-collab-test-${process.pid}-${Date.now()}`);

// Must be set before any src/ module is imported (module-level const in spec-store.ts)
process.env.SPEC_COLLAB_DATA_DIR = tmpDir;
process.env.RIFF_DATA_DIR = tmpDir;

// Hermetic HOME so the proxy keystore and ~/.riff/contacts.json don't pick
// up the developer's real credentials. Both the test process and any
// spawned proxy child inherit this.
const tmpHome = path.join(tmpDir, 'home');
fsSync.mkdirSync(tmpHome, { recursive: true });
process.env.HOME = tmpHome;

// Force the auth path on. dotenv (loaded by src/index.ts) does not clobber
// existing env vars, so this overrides .env. The auth middleware checks
// !!GOOGLE_CLIENT_ID for dev-mode detection — value just needs to be truthy.
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.GITHUB_CLIENT_ID = '';
process.env.GITHUB_CLIENT_SECRET = '';

// Disable rate limiting globally for tests. Limiter state is module-level
// and keyed by IP (127.0.0.1 in supertest), so it bleeds across files and
// burns through low-budget limiters like /oauth/register (10/hour/IP).
// Tests that specifically assert rate-limit behavior MUST delete this var
// around the assertion and restore it afterward.
process.env.RIFF_DISABLE_RATE_LIMIT = 'true';

// Disable email notifications in tests. MUST set to empty string, not delete —
// src/index.ts imports 'dotenv/config' which re-reads .env at import time. dotenv
// treats "already set" (even to empty) as "don't override", but a delete would
// let it restore the real key from .env and every e2e test would spray real
// Resend traffic to test.com fixtures. All send sites check `if (!apiKey)` so
// empty-string is equivalent to unset for the short-circuit.
process.env.RESEND_API_KEY = '';

// Generate a fresh ES256 keypair for the auth tests. Top-level await is fine
// in vitest setup files (ESM). Set BEFORE any src/auth/* module is loaded.
{
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  process.env.RIFF_JWT_PRIVATE_KEY = await exportPKCS8(privateKey);
  process.env.RIFF_JWT_PUBLIC_KEY = await exportSPKI(publicKey);
  process.env.RIFF_JWT_ISSUER = 'https://test.getriff.org';
  process.env.RIFF_JWT_AUDIENCE = 'riff-api-test';
}

beforeAll(async () => {
  await fs.mkdir(path.join(tmpDir, 'specs'), { recursive: true });
});

afterAll(async () => {
  // Fire-and-forget security alerts may still be appending to the audit log.
  const { flushSecurityAlerts } = await import('../src/notifications/security.js');
  await flushSecurityAlerts();
  await fs.rm(tmpDir, { recursive: true, force: true });
});
