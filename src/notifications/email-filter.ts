// Second line of defense against test/dev email addresses hitting Resend in
// production. The first line is test/setup.ts stubbing RESEND_API_KEY; this
// filter catches the class of bugs where that stub is bypassed (e.g. a
// long-running dev server loaded .env and is receiving test-shaped traffic,
// or a new env-loading path gets added that skips the setup file).
//
// Why it matters: deliverability on Resend is scored by recent bounce/
// complaint history. One e2e run to bob-${Date.now()}@test.com that bounces
// is cheap in isolation and catastrophic at volume — we hit 30% bounce rate
// and our sender reputation tanks for real users. Dropping these sends at
// the application layer is a hard gate, not a polite request.

const RESERVED_DOMAINS = new Set<string>([
  // RFC 2606 §3 — second-level reserved domains. Never route real mail.
  'example.com',
  'example.net',
  'example.org',
  // Loopback-ish shapes that occasionally leak out of local dev configs.
  'localhost',
  // Project-specific: every e2e test fixture uses @test.com. test.com is a
  // real registered domain and its MX will reject unknown locals, which is
  // exactly what was driving the bounce rate. If a real user ever signs up
  // with a test.com address they can be whitelisted via RIFF_EMAIL_ALLOWLIST.
  'test.com',
]);

// RFC 2606 §2 — reserved TLDs. Any domain ending in these is not real.
const RESERVED_TLDS = ['.test', '.example', '.invalid', '.localhost'];

function parseCsv(value: string | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

const EXTRA_DENY_DOMAINS = parseCsv(process.env.RIFF_EMAIL_DENYLIST);
const ALLOW_EMAILS = parseCsv(process.env.RIFF_EMAIL_ALLOWLIST);

export function isDummyEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return true;
  if (ALLOW_EMAILS.has(normalized)) return false;

  const at = normalized.lastIndexOf('@');
  if (at < 0) return true;
  const domain = normalized.slice(at + 1);
  if (!domain) return true;

  if (RESERVED_DOMAINS.has(domain)) return true;
  if (EXTRA_DENY_DOMAINS.has(domain)) return true;
  if (RESERVED_TLDS.some(tld => domain.endsWith(tld))) return true;
  return false;
}

export function filterDummyRecipients(emails: string[]): string[] {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const e of emails) {
    if (isDummyEmail(e)) dropped.push(e);
    else kept.push(e);
  }
  if (dropped.length) {
    console.log(`[email] suppressed ${dropped.length} dummy recipient(s): ${dropped.join(', ')}`);
  }
  return kept;
}
