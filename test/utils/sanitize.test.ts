import { describe, it, expect } from 'vitest';
import { sanitizeForPath, validateEmail } from '../../src/utils/sanitize.js';

describe('sanitizeForPath', () => {
  it('accepts normal strings', () => {
    expect(sanitizeForPath('hello-world')).toBe('hello-world');
    expect(sanitizeForPath('my_file_123')).toBe('my_file_123');
  });

  it('rejects strings with forward slash', () => {
    expect(() => sanitizeForPath('a/b')).toThrow('Path separators not allowed');
    expect(() => sanitizeForPath('../etc')).toThrow('Path separators not allowed');
  });

  it('rejects strings with backslash', () => {
    expect(() => sanitizeForPath('a\\b')).toThrow('Path separators not allowed');
  });

  it('rejects strings with double dots', () => {
    expect(() => sanitizeForPath('foo..bar')).toThrow('Path traversal not allowed');
    expect(() => sanitizeForPath('..')).toThrow('Path traversal not allowed');
  });

  it('rejects null bytes', () => {
    expect(() => sanitizeForPath('foo\0bar')).toThrow('Null bytes not allowed');
  });

  it('rejects empty string', () => {
    expect(() => sanitizeForPath('')).toThrow('Path input required');
  });

  it('rejects only dots', () => {
    expect(() => sanitizeForPath('.')).toThrow('Invalid path segment');
    expect(() => sanitizeForPath('...')).toThrow('Path traversal not allowed');
  });

  it('strips control characters', () => {
    expect(sanitizeForPath('hello\x01world')).toBe('helloworld');
    expect(sanitizeForPath('test\x7fname')).toBe('testname');
  });

  it('rejects when only control chars remain', () => {
    expect(() => sanitizeForPath('\x01\x02')).toThrow('Invalid path segment');
  });
});

describe('validateEmail', () => {
  it('accepts valid email and returns lowercased', () => {
    expect(validateEmail('Alice@Example.COM')).toBe('alice@example.com');
  });

  it('trims whitespace', () => {
    expect(validateEmail('  bob@test.com  ')).toBe('bob@test.com');
  });

  it('accepts email with subdomains', () => {
    expect(validateEmail('user@sub.domain.co.uk')).toBe('user@sub.domain.co.uk');
  });

  it('rejects missing @', () => {
    expect(() => validateEmail('notanemail')).toThrow('Invalid email format');
  });

  it('rejects path separators in email', () => {
    expect(() => validateEmail('a/b@test.com')).toThrow('Email contains invalid characters');
  });

  it('rejects backslash in email', () => {
    expect(() => validateEmail('a\\b@test.com')).toThrow();
  });

  it('rejects null bytes', () => {
    expect(() => validateEmail('a\0b@test.com')).toThrow();
  });

  it('rejects empty string', () => {
    expect(() => validateEmail('')).toThrow('Email required');
  });

  it('rejects email exceeding 254 characters', () => {
    const longLocal = 'a'.repeat(250);
    expect(() => validateEmail(`${longLocal}@test.com`)).toThrow('Email too long');
  });

  it('rejects double @', () => {
    expect(() => validateEmail('a@@b.com')).toThrow('Invalid email format');
  });
});
