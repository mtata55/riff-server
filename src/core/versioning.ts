import { createTwoFilesPatch } from 'diff';
import { withSpecLock } from '../utils/file-lock.js';
import * as specStore from '../store/spec-store.js';
import * as versionStore from '../store/version-store.js';
import * as changelogStore from '../store/changelog-store.js';
import { eventBus } from '../sse/event-bus.js';
import type { VersionSnapshot } from '../models/types.js';

export async function listVersions(params: {
  specId: string;
  limit: number;
  offset: number;
}): Promise<{ versions: Omit<VersionSnapshot, 'content'>[]; hasMore: boolean }> {
  return versionStore.listVersions(params.specId, params.limit, params.offset);
}

export async function getVersion(params: {
  specId: string;
  version: number;
}): Promise<VersionSnapshot | null> {
  return versionStore.getVersion(params.specId, params.version);
}

export async function diffVersions(params: {
  specId: string;
  from: number;
  to: number;
}): Promise<{ diff: string }> {
  const fromSnapshot = await versionStore.getVersion(params.specId, params.from);
  const toSnapshot = await versionStore.getVersion(params.specId, params.to);

  if (!fromSnapshot) {
    throw new Error(`Version ${params.from} not found`);
  }
  if (!toSnapshot) {
    throw new Error(`Version ${params.to} not found`);
  }

  const diff = createTwoFilesPatch(
    `v${params.from}`,
    `v${params.to}`,
    fromSnapshot.content,
    toSnapshot.content,
    '',
    '',
    { context: 3 }
  );

  return { diff };
}

export async function rollback(params: {
  specId: string;
  version: number;
  participantName: string;
  message: string;
  expectedVersion: number;
}): Promise<{ version: number } | { conflict: true; currentVersion: number }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const meta = await specStore.readMeta(params.specId);

    if (meta.status === 'finalized') {
      throw new Error('Cannot rollback a finalized spec');
    }

    if (meta.currentVersion >= meta.maxVersions) {
      throw new Error(`Version limit reached (${meta.maxVersions}). Finalize the spec or increase the limit.`);
    }

    if (meta.currentVersion !== params.expectedVersion) {
      return {
        conflict: true as const,
        currentVersion: meta.currentVersion,
      };
    }

    const targetSnapshot = await versionStore.getVersion(params.specId, params.version);
    if (!targetSnapshot) {
      throw new Error(`Version ${params.version} not found`);
    }

    const newVersion = meta.currentVersion + 1;
    const now = new Date().toISOString();

    await specStore.writeContent(params.specId, targetSnapshot.content);

    await versionStore.saveVersion(params.specId, {
      version: newVersion,
      createdAt: now,
      createdBy: params.participantName,
      message: params.message || `Rollback to v${params.version}`,
      content: targetSnapshot.content,
    });

    meta.currentVersion = newVersion;
    const participant = meta.participants.find(p => p.name === params.participantName);
    if (participant) {
      participant.lastActiveAt = now;
    }
    await specStore.writeMeta(params.specId, meta);

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'version_rollback',
      participant: params.participantName,
      version: newVersion,
      targetVersion: params.version,
      summary: `${params.participantName} rolled back to v${params.version}`,
    });

    eventBus.emit(params.specId, {
      type: 'version_rollback',
      data: { version: newVersion, targetVersion: params.version, participant: params.participantName },
    });

    return { version: newVersion };
  });
}
