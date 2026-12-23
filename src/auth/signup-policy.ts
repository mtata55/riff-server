/**
 * Who may create an account on this server.
 *
 * Self-signup is OFF unless RIFF_SELF_SIGNUP is explicitly 'true' or '1', so a
 * missing or misspelled setting fails closed. With it off, a verified email
 * still gets an account when someone with authority over the server vouched for
 * it: the operator (RIFF_ADMIN_EMAIL, RIFF_ALLOWED_DOMAIN) or an existing user
 * (a pending invite, or a place on a spec). People who used the server before
 * accounts existed are in the user registry only; they get back in too. The
 * registry holds only people who have signed in, never mere message recipients.
 *
 * Every sign-in flow that can create an account must ask mayCreateAccount().
 * Gating only the /signup pages is not enough: web, CLI, device and connector
 * sign-ins all create accounts too.
 */
import { findPendingInvite } from '../store/invite-store.js';
import { listSpecs, readMeta } from '../store/spec-store.js';
import { hasUser } from '../store/user-registry.js';

export function isSelfSignupEnabled(): boolean {
  const value = (process.env.RIFF_SELF_SIGNUP ?? '').trim().toLowerCase();
  return value === 'true' || value === '1';
}

async function isSpecParticipant(email: string): Promise<boolean> {
  for (const specId of await listSpecs()) {
    try {
      const meta = await readMeta(specId);
      if (meta.participants.some(p => p.email?.toLowerCase().trim() === email)) return true;
    } catch {
      // An unreadable spec vouches for nobody.
    }
  }
  return false;
}

/** `email` must already be verified by the identity provider. */
export async function mayCreateAccount(email: string): Promise<boolean> {
  if (isSelfSignupEnabled()) return true;

  const canonical = email.toLowerCase().trim();
  if (canonical === process.env.RIFF_ADMIN_EMAIL?.toLowerCase().trim()) return true;

  const allowedDomain = (process.env.RIFF_ALLOWED_DOMAIN || process.env.SPEC_COLLAB_ALLOWED_DOMAIN)?.toLowerCase().trim();
  if (allowedDomain && canonical.split('@')[1] === allowedDomain) return true;

  if (await hasUser(canonical)) return true;
  if (await findPendingInvite(canonical)) return true;
  return isSpecParticipant(canonical);
}
