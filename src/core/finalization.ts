import fs from 'node:fs/promises';
import path from 'node:path';
import { withSpecLock } from '../utils/file-lock.js';
import * as specStore from '../store/spec-store.js';
import * as versionStore from '../store/version-store.js';
import * as changelogStore from '../store/changelog-store.js';
import { eventBus } from '../sse/event-bus.js';
import type { FinalizedOutput } from '../models/types.js';

export async function finalize(params: {
  specId: string;
  participantName: string;
  message?: string;
}): Promise<{ finalizedAt: string }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const meta = await specStore.readMeta(params.specId);

    if (meta.status === 'finalized') {
      throw new Error('Spec is already finalized');
    }

    const now = new Date().toISOString();
    meta.status = 'finalized';
    meta.finalizedAt = now;
    meta.finalizedBy = params.participantName;

    const participant = meta.participants.find(p => p.name === params.participantName);
    if (participant) {
      participant.lastActiveAt = now;
    }

    await specStore.writeMeta(params.specId, meta);

    const content = await specStore.readContent(params.specId);
    const discussions = await specStore.readDiscussions(params.specId);

    // Gather version history
    const allVersions = await versionStore.listVersions(params.specId, 1000, 0);
    const editHistory = allVersions.versions
      .reverse()
      .map(v => ({ version: v.version, by: v.createdBy, message: v.message }));

    const resolvedDiscussions = discussions.discussions
      .filter(d => d.status === 'resolved')
      .map(d => ({
        topic: d.topic,
        heading: d.heading,
        resolution: d.resolution,
        openedBy: d.openedBy,
      }));

    const openItems = discussions.discussions
      .filter(d => d.status === 'open')
      .map(d => ({
        topic: d.topic,
        heading: d.heading,
        openedBy: d.openedBy,
      }));

    // Generate finalized markdown
    const participantNames = meta.participants.map(p => p.name).join(', ');
    const dateStr = new Date(now).toISOString().split('T')[0];
    let mdOutput = `# ${meta.title}\n\n`;
    mdOutput += `> Finalized by ${params.participantName} on ${dateStr}\n`;
    mdOutput += `> Participants: ${participantNames}\n`;
    mdOutput += `> Version: v${meta.currentVersion} (${meta.currentVersion - 1} edits)\n\n`;
    mdOutput += `---\n\n`;
    mdOutput += content;
    mdOutput += `\n\n---\n\n`;

    if (resolvedDiscussions.length > 0) {
      mdOutput += `## Key Discussions\nResolved discussions that shaped the spec:\n\n`;
      for (const d of resolvedDiscussions) {
        mdOutput += `- **${d.topic}**`;
        if (d.heading) mdOutput += ` (re: ${d.heading})`;
        mdOutput += `\n  Opened by ${d.openedBy}.`;
        if (d.resolution) mdOutput += ` Resolution: ${d.resolution}`;
        mdOutput += `\n\n`;
      }
    }

    if (openItems.length > 0) {
      mdOutput += `## Open Items\nDiscussions not yet resolved at finalization:\n\n`;
      for (const d of openItems) {
        mdOutput += `- **${d.topic}**`;
        if (d.heading) mdOutput += ` (re: ${d.heading})`;
        mdOutput += `\n  Opened by ${d.openedBy}. No resolution yet.\n\n`;
      }
    }

    // Generate finalized JSON
    const jsonOutput: FinalizedOutput = {
      specId: params.specId,
      title: meta.title,
      version: meta.currentVersion,
      finalizedAt: now,
      finalizedBy: params.participantName,
      participants: meta.participants.map(p => p.name),
      content,
      resolvedDiscussions,
      openItems,
      versionCount: meta.currentVersion,
      editHistory,
    };

    const finalizedDir = path.join(specStore.getSpecDir(params.specId), 'finalized');
    await fs.mkdir(finalizedDir, { recursive: true });
    await fs.writeFile(path.join(finalizedDir, 'spec.md'), mdOutput);
    await fs.writeFile(path.join(finalizedDir, 'spec.json'), JSON.stringify(jsonOutput, null, 2));

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'spec_finalized',
      participant: params.participantName,
      summary: `${params.participantName} finalized the spec`,
    });

    eventBus.emit(params.specId, {
      type: 'spec_finalized',
      data: { participant: params.participantName, version: meta.currentVersion },
    });

    return { finalizedAt: now };
  });
}

export async function exportSpec(params: {
  specId: string;
  format: 'markdown' | 'json';
  include: 'content' | 'discussions' | 'history' | 'all';
}): Promise<unknown> {
  const meta = await specStore.readMeta(params.specId);

  if (meta.status === 'finalized') {
    // Read from finalized directory
    const finalizedDir = path.join(specStore.getSpecDir(params.specId), 'finalized');

    if (params.format === 'markdown') {
      const md = await fs.readFile(path.join(finalizedDir, 'spec.md'), 'utf-8');
      return { format: 'markdown', content: md };
    }

    const jsonStr = await fs.readFile(path.join(finalizedDir, 'spec.json'), 'utf-8');
    const jsonData = JSON.parse(jsonStr) as FinalizedOutput;

    if (params.include === 'content') {
      return {
        format: 'json',
        specId: jsonData.specId,
        title: jsonData.title,
        version: jsonData.version,
        finalizedAt: jsonData.finalizedAt,
        finalizedBy: jsonData.finalizedBy,
        content: jsonData.content,
      };
    }

    if (params.include === 'discussions') {
      return {
        format: 'json',
        specId: jsonData.specId,
        content: jsonData.content,
        resolvedDiscussions: jsonData.resolvedDiscussions,
        openItems: jsonData.openItems,
      };
    }

    if (params.include === 'history') {
      return {
        format: 'json',
        specId: jsonData.specId,
        content: jsonData.content,
        editHistory: jsonData.editHistory,
        versionCount: jsonData.versionCount,
      };
    }

    // all
    return { format: 'json', ...jsonData };
  }

  // Not finalized yet — return current content
  const content = await specStore.readContent(params.specId);
  if (params.format === 'markdown') {
    return { format: 'markdown', content, status: 'drafting' };
  }

  const result: Record<string, unknown> = {
    format: 'json',
    specId: params.specId,
    title: meta.title,
    status: 'drafting',
    version: meta.currentVersion,
    content,
  };

  if (params.include === 'discussions' || params.include === 'all') {
    const discussions = await specStore.readDiscussions(params.specId);
    result.discussions = discussions.discussions;
  }

  if (params.include === 'history' || params.include === 'all') {
    const allVersions = await versionStore.listVersions(params.specId, 1000, 0);
    result.editHistory = allVersions.versions.reverse().map(v => ({
      version: v.version,
      by: v.createdBy,
      message: v.message,
    }));
  }

  return result;
}
