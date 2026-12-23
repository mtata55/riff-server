/**
 * Vendor-drift alerting: an allowlist rejection of a known-vendor host must
 * be classified as drift (and would page), while random hosts stay log-only.
 * Born from the claude.ai → claude.com migration that broke web-connector
 * DCR silently for months.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  matchVendorFamily,
  alertVendorDrift,
  _resetVendorDriftForTests,
} from '../../src/notifications/vendor-drift.js';

describe('matchVendorFamily', () => {
  it('maps claude.ai and claude.com hosts to anthropic', () => {
    expect(matchVendorFamily('https://claude.ai/api/mcp/auth_callback')).toBe('anthropic');
    expect(matchVendorFamily('https://claude.com/api/mcp/auth_callback')).toBe('anthropic');
  });

  it('matches subdomains of a vendor domain', () => {
    expect(matchVendorFamily('https://connectors.claude.com/cb')).toBe('anthropic');
    expect(matchVendorFamily('https://auth.chatgpt.com/connector/oauth/abc')).toBe('openai');
  });

  it('does not match lookalike hosts (suffix without dot boundary)', () => {
    expect(matchVendorFamily('https://evilclaude.com/cb')).toBeNull();
    expect(matchVendorFamily('https://claude.com.evil.example/cb')).toBeNull();
  });

  it('returns null for unrelated hosts and unparseable URIs', () => {
    expect(matchVendorFamily('https://evil.example.com/cb')).toBeNull();
    expect(matchVendorFamily('not a uri')).toBeNull();
  });
});

describe('alertVendorDrift', () => {
  const savedKey = process.env.RESEND_API_KEY;
  const savedAdmin = process.env.RIFF_ADMIN_EMAIL;

  beforeEach(() => {
    _resetVendorDriftForTests();
    delete process.env.RESEND_API_KEY;
    delete process.env.RIFF_ADMIN_EMAIL;
  });

  afterEach(() => {
    if (savedKey !== undefined) process.env.RESEND_API_KEY = savedKey;
    if (savedAdmin !== undefined) process.env.RIFF_ADMIN_EMAIL = savedAdmin;
  });

  it('skips non-vendor URIs without touching dedup state', async () => {
    const decision = await alertVendorDrift({
      rejectedUri: 'https://evil.example.com/cb',
      endpoint: 'POST /oauth/register',
    });
    expect(decision).toBe('skipped:not-vendor');
  });

  it('classifies a vendor URI as drift; unconfigured env stops short of sending', async () => {
    const decision = await alertVendorDrift({
      rejectedUri: 'https://claude.com/api/mcp/auth_callback',
      endpoint: 'POST /oauth/register',
    });
    expect(decision).toBe('skipped:unconfigured');
  });

  it('dedupes repeat rejections of the same URI within the window', async () => {
    const params = {
      rejectedUri: 'https://claude.com/api/mcp/auth_callback',
      endpoint: 'POST /oauth/register',
    };
    await alertVendorDrift(params);
    const second = await alertVendorDrift(params);
    expect(second).toBe('skipped:deduped');
  });

  it('does not dedupe a different rejection reason for the same URI', async () => {
    const uri = 'https://claude.ai/api/mcp/auth_callback';
    await alertVendorDrift({ rejectedUri: uri, endpoint: 'POST /oauth/register', reason: 'unknown-field:application_type' });
    const different = await alertVendorDrift({ rejectedUri: uri, endpoint: 'POST /oauth/register', reason: 'unknown-field:new_thing' });
    expect(different).toBe('skipped:unconfigured');
  });

  it('tracks dedup per URI, not globally', async () => {
    await alertVendorDrift({
      rejectedUri: 'https://claude.com/api/mcp/auth_callback',
      endpoint: 'POST /oauth/register',
    });
    const other = await alertVendorDrift({
      rejectedUri: 'https://chatgpt.com/connector/oauth/xyz',
      endpoint: 'POST /oauth/register',
    });
    expect(other).toBe('skipped:unconfigured');
  });
});
