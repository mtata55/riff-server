import { createSpec, uploadSpec } from '../src/core/spec-lifecycle.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { issueDevice } from '../src/store/token-store.js';
import { createUser, findUserByEmail } from '../src/store/user-store.js';
import { DEFAULT_CLI_SCOPES } from '../src/auth/scopes.js';

/**
 * Mint a JWT for a test user. Creates the user-store record if absent and
 * issues a device. Returns the bearer token plus context for assertions.
 *
 * Used by e2e tests that exercise authenticated routes without going through
 * the full OAuth federation flow.
 */
export async function mintTestJwt(input: { email: string; name?: string }): Promise<{
  token: string;
  userId: string;
  deviceId: string;
  email: string;
}> {
  const email = input.email.toLowerCase();
  let user = await findUserByEmail(email);
  if (!user) {
    user = await createUser({
      email,
      displayName: input.name ?? email.split('@')[0],
      provider: { type: 'google', sub: `test-${email}` },
    });
  }
  const issued = await issueDevice({ userId: user.userId, scopes: DEFAULT_CLI_SCOPES });
  const token = await signAccessToken({
    sub: user.userId,
    email: user.email,
    scopes: DEFAULT_CLI_SCOPES,
    deviceId: issued.device.deviceId,
  });
  return { token, userId: user.userId, deviceId: issued.device.deviceId, email: user.email };
}

export async function createTestSpec(overrides?: {
  title?: string;
  description?: string;
  participantName?: string;
  email?: string;
}) {
  const result = await createSpec({
    title: overrides?.title ?? 'Test Spec',
    description: overrides?.description ?? 'A test specification',
    participantName: overrides?.participantName ?? 'alice',
    email: overrides?.email,
  });
  return result;
}

export async function createSpecWithContent(
  content: string,
  participant?: string,
) {
  const { specId } = await createTestSpec({ participantName: participant ?? 'alice' });
  const { version } = await uploadSpec({
    specId,
    participantName: participant ?? 'alice',
    content,
    message: 'Initial upload',
    expectedVersion: 0,
  });
  return { specId, version };
}
