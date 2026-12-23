import type { Session, ChangelogEvent } from '../models/types.js';
import * as changelogStore from '../store/changelog-store.js';

const sessions = new Map<string, Session>();

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 10;
const SESSION_TIMEOUT_MS = 30 * 60_000;

export function enterSession(sessionId: string, specId: string, participantName: string, email?: string): Session {
  const now = new Date().toISOString();
  const existing = sessions.get(sessionId);
  if (existing && existing.specId === specId) {
    existing.lastActiveAt = now;
    if (email) existing.email = email;
    return existing;
  }

  const session: Session = {
    specId,
    participantName,
    email,
    enteredAt: now,
    lastActiveAt: now,
    mutationTimestamps: [],
  };
  sessions.set(sessionId, session);
  return session;
}

// --- DM rate limiting (email-keyed, no session needed) ---

const dmMutationLimits = new Map<string, number[]>();
const dmReadLimits = new Map<string, number[]>();

const DM_MUTATION_MAX = 10;
const DM_READ_MAX = 30;

export function checkDmRateLimit(email: string, type: 'mutation' | 'read' = 'mutation'): { allowed: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const limits = type === 'mutation' ? dmMutationLimits : dmReadLimits;
  const max = type === 'mutation' ? DM_MUTATION_MAX : DM_READ_MAX;

  let timestamps = limits.get(email) || [];
  timestamps = timestamps.filter(t => now - t < RATE_LIMIT_WINDOW_MS);

  if (timestamps.length >= max) {
    const oldest = timestamps[0];
    const retryAfterSeconds = Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000);
    return { allowed: false, retryAfterSeconds };
  }

  timestamps.push(now);
  limits.set(email, timestamps);
  return { allowed: true };
}

export function exitSession(sessionId: string): void {
  sessions.delete(sessionId);
}

export function getSession(sessionId: string): Session | null {
  const session = sessions.get(sessionId);
  if (session) {
    session.lastActiveAt = new Date().toISOString();
  }
  return session || null;
}

export function checkRateLimit(sessionId: string): { allowed: boolean; retryAfterSeconds?: number } {
  const session = sessions.get(sessionId);
  if (!session) return { allowed: true };

  const now = Date.now();
  // Keep only timestamps within the window
  session.mutationTimestamps = session.mutationTimestamps.filter(
    t => now - t < RATE_LIMIT_WINDOW_MS
  );

  if (session.mutationTimestamps.length >= RATE_LIMIT_MAX) {
    const oldest = session.mutationTimestamps[0];
    const retryAfterSeconds = Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000);
    return { allowed: false, retryAfterSeconds };
  }

  return { allowed: true };
}

export function recordMutation(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (session) {
    session.mutationTimestamps.push(Date.now());
  }
}

export async function getRecentActivity(
  specId: string,
  since: string
): Promise<ChangelogEvent[]> {
  const result = await changelogStore.getChangelog(specId, since, 10);
  return result.events;
}

// Sweep expired sessions every 60s
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - new Date(session.lastActiveAt).getTime() > SESSION_TIMEOUT_MS) {
      sessions.delete(id);
    }
  }
}, 60_000).unref();
