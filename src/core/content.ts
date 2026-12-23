import { createTwoFilesPatch } from 'diff';
import type { SpecMeta } from '../models/types.js';
import { withSpecLock } from '../utils/file-lock.js';
import * as specStore from '../store/spec-store.js';
import * as versionStore from '../store/version-store.js';
import * as changelogStore from '../store/changelog-store.js';
import { eventBus } from '../sse/event-bus.js';

export async function updateSpec(params: {
  specId: string;
  participantName: string;
  content: string;
  message: string;
  expectedVersion: number;
  sentVia?: string;
}): Promise<{ version: number } | { conflict: true; currentVersion: number; diff: string }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const meta = await specStore.readMeta(params.specId);

    if (meta.status === 'finalized') {
      throw new Error('Cannot update a finalized spec');
    }

    if (meta.currentVersion >= meta.maxVersions) {
      throw new Error(`Version limit reached (${meta.maxVersions}). Finalize the spec or increase the limit.`);
    }

    // Optimistic concurrency check
    if (meta.currentVersion !== params.expectedVersion) {
      const currentContent = await specStore.readContent(params.specId);
      const oldVersion = await versionStore.getVersion(params.specId, params.expectedVersion);
      const oldContent = oldVersion?.content || '';

      const diffOutput = createTwoFilesPatch(
        `v${params.expectedVersion}`,
        `v${meta.currentVersion}`,
        oldContent,
        currentContent,
        '',
        '',
        { context: 3 }
      );

      return {
        conflict: true as const,
        currentVersion: meta.currentVersion,
        diff: diffOutput,
      };
    }

    const newVersion = meta.currentVersion + 1;
    const now = new Date().toISOString();

    await specStore.writeContent(params.specId, params.content);

    await versionStore.saveVersion(params.specId, {
      version: newVersion,
      createdAt: now,
      createdBy: params.participantName,
      message: params.message,
      content: params.content,
      ...(params.sentVia && { sentVia: params.sentVia }),
    });

    meta.currentVersion = newVersion;
    const participant = meta.participants.find(p => p.name === params.participantName);
    if (participant) {
      participant.lastActiveAt = now;
    }
    await specStore.writeMeta(params.specId, meta);

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'spec_updated',
      participant: params.participantName,
      version: newVersion,
      summary: `${params.participantName}: ${params.message}`,
      ...(params.sentVia && { sentVia: params.sentVia }),
    });

    eventBus.emit(params.specId, {
      type: 'spec_updated',
      data: { version: newVersion, participant: params.participantName, message: params.message },
    });

    return { version: newVersion };
  });
}
