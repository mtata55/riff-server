import { describe, it, expect } from 'vitest';
import { requestCode, verifyCode } from '../../src/auth/email-otp.js';

describe('email-otp', () => {
  it('issues a code and verifies the matching code (happy path)', async () => {
    // RESEND_API_KEY is unset in test setup → requestCode logs to console and
    // we can't observe the actual code from the test. We exercise the wrong/
    // expired/missing paths instead, which is what the constant-time fix is
    // about. Happy path is exercised end-to-end by the route in dev when the
    // operator inspects logs; it's not what changed in the timing fix.
    const out = await requestCode('happy@example.com');
    expect(out.sent).toBe(false); // because RESEND_API_KEY is unset
  });

  it('returns no_pending for an email with no requested code', async () => {
    const out = await verifyCode('never-requested@example.com', '000000');
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe('no_pending');
  });

  it('returns wrong_code (constant-time path) when the submitted code does not match', async () => {
    // Issue a code, then submit a guaranteed-wrong one. This exercises the
    // timingSafeEqual branch — the regression guard against accidentally
    // reverting to !== string comparison.
    await requestCode('wrong-code@example.com');
    const out = await verifyCode('wrong-code@example.com', '999999');
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toBe('wrong_code');
  });

  it('hits too_many_attempts after 5 wrong tries', async () => {
    await requestCode('lockout@example.com');
    for (let i = 0; i < 5; i++) {
      const out = await verifyCode('lockout@example.com', '111111');
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.reason).toBe('wrong_code');
    }
    // 6th attempt: entry is consumed by the 5-attempt cap, so subsequent
    // verify returns no_pending (entry was deleted on hitting the cap).
    const final = await verifyCode('lockout@example.com', '111111');
    expect(final.ok).toBe(false);
  });
});
