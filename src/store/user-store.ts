/**
 * User store — the federated-identity replacement for user-registry.ts.
 *
 * The legacy registry was just `{email, displayName, lastSeen}`. The new
 * model is a real users table with stable IDs and a list of linked identity
 * providers, so that:
 *
 *   - One user can sign in via Google OR GitHub OR Email OTP and we recognise
 *     them as the same person (linked by primary email).
 *   - Spec/DM authorship is keyed on userId, not email, so renaming/changing
 *     email later doesn't break historical attribution.
 *   - Stub records can exist for emails that show up as participants in specs
 *     but have never federated. When that person eventually signs in, the
 *     linker matches by email and removes the stub flag, preserving the
 *     decision trace.
 *
 * During Phase 1 this coexists with user-registry.ts. Phase 2 deletes the
 * registry and migrates writers over.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withSpecLock } from '../utils/file-lock.js';
import { getDataDir } from './spec-store.js';
import * as userRegistry from './user-registry.js';

export type ProviderType = 'google' | 'github' | 'email-otp' | 'bootstrap';

export interface LinkedProvider {
  type: ProviderType;
  /** The provider's stable identifier for this user (e.g. Google `sub`, GitHub user id). */
  sub: string;
  linkedAt: string;
}

export interface User {
  cliJoin?: { inviteDigest:string; initialTokenHash:string; deviceId:string; authVersion:number; completedAt?:string };
  webLink?: { digest:string; deviceId:string; authVersion:number; expiresAt:number };
  vouchedByOwner?: boolean;
  emailVerified?: boolean;
  allowLink?: string;
  disabledAt?: string;
  authVersion?: number;
  resetAt?: number;
  recovery?: {hash:string; expires:number};
  passkeys?: {id:string;publicKey:string;counter:number}[];
  userId: string;
  email: string; // canonical, lowercased
  displayName: string;
  providers: LinkedProvider[];
  createdAt: string;
  /** True if this record was auto-created from a spec participant list and the
   *  person has never actually federated yet. Cleared on first federation. */
  stub?: boolean;
}

interface UserStoreFile {
  users: User[];
}

function getUsersDir(): string {
  return path.join(getDataDir(), 'users');
}

function getUsersFilePath(): string {
  return path.join(getUsersDir(), 'users.json');
}

async function readFile(): Promise<UserStoreFile> {
  try {
    const data = await fs.readFile(getUsersFilePath(), 'utf-8');
    return JSON.parse(data) as UserStoreFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { users: [] };
    throw err;
  }
}

async function writeFile(file: UserStoreFile): Promise<void> {
  await fs.mkdir(getUsersDir(), { recursive: true });
  const tmp = getUsersFilePath() + '.' + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(file, null, 2), {mode:0o600});
  await fs.rename(tmp, getUsersFilePath());
}

function canon(email: string): string {
  return email.toLowerCase().trim();
}

export async function findUserByEmail(email: string): Promise<User | null> {
  const file = await readFile();
  const c = canon(email);
  return file.users.find(u => u.email === c) ?? null;
}

export async function findUserById(userId: string): Promise<User | null> {
  const file = await readFile();
  return file.users.find(u => u.userId === userId && !u.disabledAt) ?? null;
}

export async function findUserByProvider(type: ProviderType, sub: string): Promise<User | null> {
  const file = await readFile();
  return file.users.find(u => u.providers.some(p => p.type === type && p.sub === sub)) ?? null;
}

export async function updateAccounts<T>(change:(users:User[]) => T | Promise<T>):Promise<T> {
  return withSpecLock(getUsersDir(), async () => {
    const file = await readFile();
    const result = await change(file.users);
    await writeFile(file);
    return result;
  });
}

export async function findCredentialOwner(id:string) {
  return (await readFile()).users.find(u => u.passkeys?.some(k => k.id === id));
}

export interface CreateUserInput {
  cliJoin?: User['cliJoin'];
  vouchedByOwner?: boolean;
  email: string;
  displayName: string;
  provider?: { type: ProviderType; sub: string };
  stub?: boolean;
}

export async function createUser(input: CreateUserInput): Promise<User> {
  return withSpecLock(getUsersDir(), async () => {
    const file = await readFile();
    const c = canon(input.email);
    const existing = file.users.find(u => u.email === c);
    if (existing) {
      throw new Error(`User with email ${c} already exists`);
    }
    if (input.cliJoin && file.users.some(u => u.cliJoin?.initialTokenHash === input.cliJoin!.initialTokenHash)) {
      throw Error('Device already registered');
    }
    const user: User = {
      ...(input.cliJoin && {cliJoin:input.cliJoin}),
      userId: `usr_${randomUUID()}`,
      email: c,
      displayName: input.displayName || c.split('@')[0],
      providers: input.provider
        ? [{ type: input.provider.type, sub: input.provider.sub, linkedAt: new Date().toISOString() }]
        : [],
      createdAt: new Date().toISOString(),
      ...(input.vouchedByOwner ? {vouchedByOwner:true,emailVerified:false} : {}),
      ...(input.stub ? { stub: true } : {}),
    };
    file.users.push(user);
    await writeFile(file);
    return user;
  });
}

/**
 * Idempotent: link a provider to an existing user. If the same provider is
 * already linked, this is a no-op. If a *different* sub for the same provider
 * type is presented, we reject — that means two people are sharing one email,
 * which is the sort of thing we want a human to look at.
 */
export async function linkProvider(userId: string, provider: { type: ProviderType; sub: string }): Promise<User> {
  return withSpecLock(getUsersDir(), async () => {
    const file = await readFile();
    const user = file.users.find(u => u.userId === userId);
    if (!user) throw new Error(`User ${userId} not found`);
    if (user.disabledAt) throw Error('Account disabled');
    const existing = user.providers.find(p => p.type === provider.type);
    if (existing) {
      if (existing.sub !== provider.sub) {
        throw new Error(
          `Provider ${provider.type} is already linked to a different account (${existing.sub} vs ${provider.sub}). Investigate manually.`,
        );
      }
      return user;
    }
    if (user.vouchedByOwner) {
      if (user.allowLink !== provider.type + ':' + user.email) throw Error('SSH approval required');
      delete user.allowLink;
    }
    user.providers.push({ type: provider.type, sub: provider.sub, linkedAt: new Date().toISOString() });
    if (user.stub) delete user.stub; // first real federation removes the stub flag
    await writeFile(file);
    return user;
  });
}

async function updateDisplayName(userId: string, displayName: string): Promise<void> {
  return withSpecLock(getUsersDir(), async () => {
    const file = await readFile();
    const user = file.users.find(u => u.userId === userId);
    if (user) {
      user.displayName = displayName;
      await writeFile(file);
    }
  });
}

/**
 * Linker entry point used by the federation callback. If a user with the
 * given email exists, link the provider to it. Otherwise create a new user.
 * Either way, returns the resulting user record.
 */
export async function findOrCreateUserFromFederation(input: {
  email: string;
  displayName: string;
  provider: { type: ProviderType; sub: string };
}): Promise<User> {
  const existing = await findUserByEmail(input.email);
  let user: User;
  if (existing) {
    user = await linkProvider(existing.userId, input.provider);
    // Update displayName from the IdP if the current one is a stub/email-derived placeholder
    if (input.displayName && user.displayName !== input.displayName) {
      const isPlaceholder = user.displayName === user.email.split('@')[0];
      if (isPlaceholder || user.stub) {
        await updateDisplayName(user.userId, input.displayName);
        user.displayName = input.displayName;
      }
    }
  } else {
    user = await createUser(input);
  }

  // Keep the legacy user-registry in sync. Federation-only users (sign in
  // but haven't sent their first DM yet) were otherwise invisible to
  // dm_lookup and looked "new" to dm_send — which spawned spurious invite
  // emails. Pre-Cowork this was masked because CLI users tend to send a
  // DM on first use, which upserts them into the registry via the send
  // path; Cowork users often just connect + read, never tripping that.
  // TODO: fold user-registry into user-store (user-store.ts docstring Phase 2).
  await userRegistry.upsertUser(user.email, user.displayName);

  return user;
}

/**
 * One-shot reconciliation: walk user-store and upsert any missing entries
 * into the legacy registry. Idempotent. Fixes accounts stranded by the
 * federation→registry desync bug that was hotfixed in this file.
 */
export async function reconcileRegistryFromUserStore(): Promise<{ checked: number; added: number }> {
  const users = await listUsers();
  let added = 0;
  for (const u of users) {
    if (!(await userRegistry.hasUser(u.email))) {
      await userRegistry.upsertUser(u.email, u.displayName);
      added++;
    }
  }
  return { checked: users.length, added };
}

/**
 * Create a stub user record for a participant email that nobody has federated
 * with yet. Used by the Phase 4 walk over per-spec emails.json files to
 * preserve historical attribution.
 */
export async function createStubUser(email: string, displayName?: string): Promise<User> {
  return createUser({ email, displayName: displayName ?? canon(email).split('@')[0], stub: true });
}

export async function listUsers(): Promise<User[]> {
  const file = await readFile();
  return file.users.slice();
}

export async function setDisplayName(userId: string, displayName: string): Promise<void> {
  await withSpecLock(getUsersDir(), async () => {
    const file = await readFile();
    const user = file.users.find(u => u.userId === userId);
    if (!user) throw new Error(`User ${userId} not found`);
    user.displayName = displayName;
    await writeFile(file);
  });
}
