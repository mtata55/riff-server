/**
 * Input sanitization for filesystem paths and email addresses.
 * Prevents path traversal, injection, and mailbox collisions.
 */

export function sanitizeForPath(input: string): string {
  if (!input || typeof input !== 'string') {
    throw new Error('Path input required');
  }

  if (/[/\\]/.test(input)) {
    throw new Error('Path separators not allowed');
  }
  if (input.includes('\0')) {
    throw new Error('Null bytes not allowed');
  }
  if (input.includes('..')) {
    throw new Error('Path traversal not allowed');
  }

  // Strip control characters
  const cleaned = input.replace(/[\x00-\x1f\x7f]/g, '');

  if (!cleaned || /^\.+$/.test(cleaned)) {
    throw new Error('Invalid path segment');
  }

  return cleaned;
}

const EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

export function validateEmail(input: string): string {
  if (!input || typeof input !== 'string') {
    throw new Error('Email required');
  }

  const trimmed = input.trim().toLowerCase();

  if (trimmed.length > 254) {
    throw new Error('Email too long');
  }
  if (!EMAIL_REGEX.test(trimmed)) {
    throw new Error('Invalid email format');
  }
  if (/[/\\\0]/.test(trimmed)) {
    throw new Error('Email contains invalid characters');
  }

  return trimmed;
}
