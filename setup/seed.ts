/**
 * Seed script — creates a realistic demo spec with discussions and version history.
 * Run with: npm run seed
 */

import * as specStore from '../src/store/spec-store.js';
import { createSpec, uploadSpec, joinSpec, listAllSpecs, getSpec } from '../src/core/spec-lifecycle.js';
import { updateSpec } from '../src/core/content.js';
import { openDiscussion, reply, resolveDiscussion } from '../src/core/discussions.js';

const PORT = process.env.SPEC_COLLAB_PORT || '3100';
const SEED_TITLE = 'Add User Authentication';

async function seed() {
  await specStore.ensureDataDir();

  // Check if seed spec already exists
  const { specs } = await listAllSpecs({});
  const existing = specs.find(s => s.title === SEED_TITLE);
  if (existing) {
    console.log(`Seed spec already exists: ${existing.specId}`);
    console.log(`  Browser: http://localhost:${PORT}/spec/${existing.specId}`);
    console.log('');
    console.log('To re-seed, delete the existing spec directory first:');
    console.log(`  rm -rf ~/.spec-collab/specs/${existing.specId}`);
    return;
  }

  // Create spec
  const { specId } = await createSpec({
    title: 'Add User Authentication',
    description: 'Design the authentication system for our web application — covering auth method, token management, API design, and security requirements.',
    participantName: 'alice',
  });

  // Mark as demo so it shows up for everyone
  const meta = (await getSpec({ specId })).meta;
  meta.demo = true;
  await specStore.writeMeta(specId, meta);

  // Add participants
  await joinSpec({ specId, participantName: 'bob' });
  await joinSpec({ specId, participantName: 'priya' });

  // v1: alice uploads initial draft
  const v1Content = `# Add User Authentication

## Context

Our web application currently has no authentication. Users can access all features without logging in. We need to add a proper authentication system before the public launch.

## Scope

- User registration and login
- Session management
- Password reset flow
- API authentication for mobile clients

## Implementation

### Auth Method

Use session-based authentication with server-side session storage in Redis.

- Sessions expire after 24 hours of inactivity
- Session data stored in Redis for fast lookup
- Cookie-based session ID sent to browser

### Password Handling

- bcrypt with cost factor 12
- Minimum 8 characters, at least one number and one special character
- Password reset via email with time-limited tokens (1 hour expiry)

## API Design

\`\`\`
POST /api/auth/register   — Create new account
POST /api/auth/login      — Authenticate and create session
POST /api/auth/logout     — Destroy session
POST /api/auth/reset      — Request password reset
POST /api/auth/reset/:token — Set new password
GET  /api/auth/me         — Get current user info
\`\`\`

## Verification

- [ ] Unit tests for auth middleware
- [ ] Integration tests for login/register flow
- [ ] Load test session store under concurrent users
- [ ] Security review of token handling
`;

  await uploadSpec({
    specId,
    participantName: 'alice',
    content: v1Content,
    message: 'Initial auth spec draft',
  });

  // v2: bob changes session-based to JWT
  const v2Content = `# Add User Authentication

## Context

Our web application currently has no authentication. Users can access all features without logging in. We need to add a proper authentication system before the public launch.

## Scope

- User registration and login
- Token management (JWT-based)
- Password reset flow
- API authentication for mobile clients

## Implementation

### Auth Method

Use JWT (JSON Web Tokens) for stateless authentication.

- Access tokens: short-lived (15 minutes), signed with RS256
- No server-side session storage needed — tokens are self-contained
- Tokens include user ID, roles, and expiration
- Validate tokens via signature verification on every request

### Password Handling

- bcrypt with cost factor 12
- Minimum 8 characters, at least one number and one special character
- Password reset via email with time-limited tokens (1 hour expiry)

## API Design

\`\`\`
POST /api/auth/register   — Create new account
POST /api/auth/login      — Authenticate, return JWT access token
POST /api/auth/logout     — Revoke token (add to blacklist)
POST /api/auth/reset      — Request password reset
POST /api/auth/reset/:token — Set new password
GET  /api/auth/me         — Get current user info (from JWT claims)
\`\`\`

## Verification

- [ ] Unit tests for JWT signing and verification
- [ ] Integration tests for login/register flow
- [ ] Test token expiration and rejection of expired tokens
- [ ] Security review of token handling
`;

  await updateSpec({
    specId,
    participantName: 'bob',
    content: v2Content,
    message: 'Switch from sessions to JWT for stateless auth',
    expectedVersion: 1,
  });

  // v3: alice adds refresh token flow
  const v3Content = `# Add User Authentication

## Context

Our web application currently has no authentication. Users can access all features without logging in. We need to add a proper authentication system before the public launch.

## Scope

- User registration and login
- Token management (JWT-based with refresh tokens)
- Password reset flow
- API authentication for mobile clients

## Implementation

### Auth Method

Use JWT (JSON Web Tokens) for stateless authentication with a refresh token flow.

- Access tokens: short-lived (15 minutes), signed with RS256
- Refresh tokens: long-lived (7 days), stored in HTTP-only cookie
- No server-side session storage needed — tokens are self-contained
- Tokens include user ID, roles, and expiration
- Validate tokens via signature verification on every request

### Refresh Token Flow

1. On login, server issues both access token and refresh token
2. Client uses access token for API calls (Authorization header)
3. When access token expires, client sends refresh token to \`/api/auth/refresh\`
4. Server validates refresh token, issues new access token
5. Refresh tokens are rotated on each use (old one invalidated)
6. On logout, refresh token is revoked server-side

### Password Handling

- bcrypt with cost factor 12
- Minimum 8 characters, at least one number and one special character
- Password reset via email with time-limited tokens (1 hour expiry)

## API Design

\`\`\`
POST /api/auth/register   — Create new account
POST /api/auth/login      — Authenticate, return access + refresh tokens
POST /api/auth/refresh    — Exchange refresh token for new access token
POST /api/auth/logout     — Revoke refresh token
POST /api/auth/reset      — Request password reset
POST /api/auth/reset/:token — Set new password
GET  /api/auth/me         — Get current user info (from JWT claims)
\`\`\`

## Verification

- [ ] Unit tests for JWT signing and verification
- [ ] Integration tests for full login → refresh → logout flow
- [ ] Test token expiration and rejection of expired tokens
- [ ] Test refresh token rotation and revocation
- [ ] Security review of token handling
`;

  await updateSpec({
    specId,
    participantName: 'alice',
    content: v3Content,
    message: 'Add refresh token flow for better UX and security',
    expectedVersion: 2,
  });

  // v4: priya adds security requirements section
  const v4Content = `# Add User Authentication

## Context

Our web application currently has no authentication. Users can access all features without logging in. We need to add a proper authentication system before the public launch.

## Scope

- User registration and login
- Token management (JWT-based with refresh tokens)
- Password reset flow
- API authentication for mobile clients
- Security hardening

## Implementation

### Auth Method

Use JWT (JSON Web Tokens) for stateless authentication with a refresh token flow.

- Access tokens: short-lived (15 minutes), signed with RS256
- Refresh tokens: long-lived (7 days), stored in HTTP-only cookie
- No server-side session storage needed — tokens are self-contained
- Tokens include user ID, roles, and expiration
- Validate tokens via signature verification on every request

### Refresh Token Flow

1. On login, server issues both access token and refresh token
2. Client uses access token for API calls (Authorization header)
3. When access token expires, client sends refresh token to \`/api/auth/refresh\`
4. Server validates refresh token, issues new access token
5. Refresh tokens are rotated on each use (old one invalidated)
6. On logout, refresh token is revoked server-side

### Password Handling

- bcrypt with cost factor 12
- Minimum 8 characters, at least one number and one special character
- Password reset via email with time-limited tokens (1 hour expiry)

## API Design

\`\`\`
POST /api/auth/register   — Create new account
POST /api/auth/login      — Authenticate, return access + refresh tokens
POST /api/auth/refresh    — Exchange refresh token for new access token
POST /api/auth/logout     — Revoke refresh token
POST /api/auth/reset      — Request password reset
POST /api/auth/reset/:token — Set new password
GET  /api/auth/me         — Get current user info (from JWT claims)
\`\`\`

## Security Requirements

### Rate Limiting
- Login attempts: max 5 per minute per IP, lockout for 15 minutes after 10 failures
- Registration: max 3 per hour per IP
- Password reset: max 3 per hour per email

### Token Security
- Access tokens must use RS256 (asymmetric) — never HS256 in production
- Refresh tokens must be opaque (not JWT), stored hashed in database
- All tokens transmitted only over HTTPS
- Refresh token cookie: HttpOnly, Secure, SameSite=Strict

### Headers & Transport
- Strict-Transport-Security header on all responses
- CORS whitelist for allowed origins only
- X-Content-Type-Options: nosniff
- CSP headers to prevent XSS

### Audit Logging
- Log all auth events: login, logout, failed attempts, password resets
- Include IP address and user agent
- Retain logs for 90 days minimum

## Verification

- [ ] Unit tests for JWT signing and verification
- [ ] Integration tests for full login → refresh → logout flow
- [ ] Test token expiration and rejection of expired tokens
- [ ] Test refresh token rotation and revocation
- [ ] Test rate limiting under burst traffic
- [ ] Penetration test for common auth vulnerabilities (OWASP Top 10)
- [ ] Security review of token handling
`;

  await updateSpec({
    specId,
    participantName: 'priya',
    content: v4Content,
    message: 'Add security requirements: rate limiting, token security, headers, audit logging',
    expectedVersion: 3,
  });

  // Discussion 1: JWT vs sessions (resolved)
  const disc1 = await openDiscussion({
    specId,
    participantName: 'bob',
    topic: 'JWT vs session tokens?',
    body: 'I think we should switch from session-based auth to JWT. Sessions require server-side storage (Redis) which adds infrastructure complexity. JWTs are stateless — the token itself contains the claims, so any server can validate it without a database lookup. This is especially important for our mobile clients and future microservices architecture.',
    heading: 'Auth Method',
  });

  await reply({
    specId,
    discussionId: disc1.discussion.id,
    participantName: 'alice',
    body: 'Good point about statelessness. My concern with JWT is token revocation — if a token is compromised, we can\'t invalidate it until it expires. With sessions, we can just delete the session from Redis. Can we mitigate this?',
  });

  await reply({
    specId,
    discussionId: disc1.discussion.id,
    participantName: 'bob',
    body: 'Yes — we use short-lived access tokens (15 min) plus refresh tokens. If a token is compromised, the window of exposure is small. For immediate revocation, we can maintain a lightweight blacklist of revoked refresh tokens. Much simpler than full session storage.',
  });

  await reply({
    specId,
    discussionId: disc1.discussion.id,
    participantName: 'priya',
    body: 'Agreed on JWT + refresh tokens. From a security perspective, make sure the access tokens use RS256 (asymmetric signing) so services can verify without access to the signing key. And refresh tokens should be opaque, not JWT — store them hashed in the database.',
  });

  await resolveDiscussion({
    specId,
    discussionId: disc1.discussion.id,
    participantName: 'alice',
    resolution: 'Use JWT with short-lived access tokens (15 min, RS256) + opaque refresh tokens (7 days, stored hashed). Refresh token rotation on each use.',
  });

  // Discussion 2: Rate limiting (open)
  const disc2 = await openDiscussion({
    specId,
    participantName: 'bob',
    topic: 'Rate limiting on auth endpoints?',
    body: 'We should define specific rate limits for auth endpoints. Login is the most sensitive — brute force attacks are a real risk. I\'m thinking 5 attempts per minute per IP, with progressive lockout. But we need to be careful not to lock out legitimate users behind a shared IP (corporate NATs, etc.).',
    heading: 'Security Requirements',
  });

  await reply({
    specId,
    discussionId: disc2.discussion.id,
    participantName: 'alice',
    body: 'Agree we need rate limiting. For the corporate NAT problem, we could combine IP-based limiting with per-account limiting. If an account has 10 failed attempts regardless of IP, lock the account and require email verification to unlock. That way shared IPs don\'t block other users.',
  });

  // Discussion 3: OAuth2 social login (open, no replies)
  await openDiscussion({
    specId,
    participantName: 'priya',
    topic: 'Should we support OAuth2 social login?',
    body: 'Many modern apps support "Sign in with Google/GitHub" as an alternative to email+password registration. This improves conversion (users don\'t need to create yet another password) and can be more secure (delegating auth to Google\'s infrastructure). Should we include OAuth2 social login in the initial scope, or defer it to a follow-up?',
    heading: 'Scope',
  });

  console.log('');
  console.log('Seed complete!');
  console.log('');
  console.log(`  Spec ID:  ${specId}`);
  console.log(`  Browser:  http://localhost:${PORT}/spec/${specId}`);
  console.log('');
  console.log('  3 participants: alice, bob, priya');
  console.log('  4 versions of the spec');
  console.log('  3 discussions (1 resolved, 2 open)');
  console.log('');
  console.log('Start the server with: npm run dev');
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
