/**
 * Email OTP — self-registration only.
 *
 * Per the locked-in policy: OTP is NOT offered on the invite landing page,
 * because the magic link the user already clicked proves inbox access. OTP
 * is only useful for users who want to create a Riff account without being
 * invited, on servers that have RIFF_SELF_SIGNUP=true.
 *
 * Storage: file-backed JSON of pending codes, locked. The code itself is
 * hashed (sha256) before storage so a snapshot of the file does not let an
 * attacker complete the flow. 6 digits, 10-minute TTL, 5-attempt limit.
 *
 * Rate limiting (3/email/hour, 10/IP/hour) is layered on at the route level
 * in Phase 1.11, not here.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { Resend } from 'resend';
import { withSpecLock } from '../utils/file-lock.js';
import { getDataDir } from '../store/spec-store.js';
import { isDummyEmail } from '../notifications/email-filter.js';

const OTP_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;

interface OtpEntry {
  email: string;
  codeHash: string;
  expiresAt: string;
  attempts: number;
}

interface OtpFile {
  entries: OtpEntry[];
}

function getOtpDir(): string {
  return path.join(getDataDir(), 'otp');
}

function getOtpPath(): string {
  return path.join(getOtpDir(), 'pending.json');
}

async function readFile(): Promise<OtpFile> {
  try {
    const data = await fs.readFile(getOtpPath(), 'utf-8');
    return JSON.parse(data) as OtpFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] };
    throw err;
  }
}

async function writeFile(file: OtpFile): Promise<void> {
  await fs.mkdir(getOtpDir(), { recursive: true });
  await fs.writeFile(getOtpPath(), JSON.stringify(file, null, 2));
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

function canon(email: string): string {
  return email.toLowerCase().trim();
}

function isExpired(entry: OtpEntry): boolean {
  return new Date(entry.expiresAt).getTime() < Date.now();
}

function generate6Digit(): string {
  // randomInt is uniform; padStart for the leading-zero case.
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/**
 * Generate a code, store its hash, and email it to the user. Existing
 * unexpired entries for the same email are replaced (idempotent — sending a
 * second code invalidates the first).
 */
export async function requestCode(email: string): Promise<{ sent: boolean }> {
  const c = canon(email);
  const code = generate6Digit();
  const entry: OtpEntry = {
    email: c,
    codeHash: hashCode(code),
    expiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000).toISOString(),
    attempts: 0,
  };
  await withSpecLock(getOtpDir(), async () => {
    const file = await readFile();
    file.entries = file.entries.filter(e => e.email !== c && !isExpired(e));
    file.entries.push(entry);
    await writeFile(file);
  });

  // Send via Resend. Failure to send returns false to the caller so the route
  // can return a meaningful error to the user.
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn(`Email OTP for ${c}: ${code} (RESEND_API_KEY not set, skipping send)`);
    return { sent: false };
  }
  if (isDummyEmail(c)) {
    console.warn(`Email OTP for ${c}: ${code} (dummy/test domain, not sending)`);
    return { sent: false };
  }
  const resend = new Resend(apiKey);
  const fromEmail = process.env.RIFF_FROM_EMAIL || process.env.SPEC_COLLAB_FROM_EMAIL || 'notifications@riff.dev';
  try {
    await resend.emails.send({
      from: fromEmail,
      to: [c],
      subject: `Riff sign-in code: ${code}`,
      text: `Your Riff sign-in code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes.`,
      html: `<p>Your Riff sign-in code is:</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${code}</p><p style="color:#888">Expires in ${OTP_TTL_MINUTES} minutes.</p>`,
    });
    return { sent: true };
  } catch (err) {
    console.error('Email OTP send failed:', (err as Error).message);
    return { sent: false };
  }
}

export type VerifyOutcome =
  | { ok: true; email: string }
  | { ok: false; reason: 'no_pending' | 'expired' | 'too_many_attempts' | 'wrong_code' };

export async function verifyCode(email: string, code: string): Promise<VerifyOutcome> {
  const c = canon(email);
  return withSpecLock(getOtpDir(), async () => {
    const file = await readFile();
    const entry = file.entries.find(e => e.email === c);
    if (!entry) return { ok: false, reason: 'no_pending' as const };
    if (isExpired(entry)) {
      file.entries = file.entries.filter(e => e !== entry);
      await writeFile(file);
      return { ok: false, reason: 'expired' as const };
    }
    if (entry.attempts >= MAX_ATTEMPTS) {
      file.entries = file.entries.filter(e => e !== entry);
      await writeFile(file);
      return { ok: false, reason: 'too_many_attempts' as const };
    }
    entry.attempts++;
    // Constant-time comparison. Both sides are sha256 hex digests so length is
    // always equal in practice — the explicit length guard is belt-and-braces
    // against accidental future divergence.
    const expected = Buffer.from(entry.codeHash, 'hex');
    const actual = Buffer.from(hashCode(code), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      await writeFile(file);
      return { ok: false, reason: 'wrong_code' as const };
    }
    // Success — consume the entry.
    file.entries = file.entries.filter(e => e !== entry);
    await writeFile(file);
    return { ok: true, email: c };
  });
}
