import fs from 'node:fs/promises';
import path from 'node:path';
import { getSpecDir } from './spec-store.js';
import type { ChangelogEvent, ChangelogData } from '../models/types.js';

async function readChangelog(specId: string): Promise<ChangelogData> {
  const filePath = path.join(getSpecDir(specId), 'changelog.json');
  try {
    const data = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(data) as ChangelogData;
  } catch {
    return { events: [] };
  }
}

async function writeChangelog(specId: string, data: ChangelogData): Promise<void> {
  const filePath = path.join(getSpecDir(specId), 'changelog.json');
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
}

export async function appendEvent(specId: string, event: ChangelogEvent): Promise<void> {
  const changelog = await readChangelog(specId);
  changelog.events.push(event);
  await writeChangelog(specId, changelog);
}

export async function getChangelog(
  specId: string,
  since?: string,
  limit: number = 20
): Promise<{ events: ChangelogEvent[]; hasMore: boolean }> {
  const changelog = await readChangelog(specId);
  let events = changelog.events;

  if (since) {
    const sinceTime = new Date(since).getTime();
    events = events.filter(e => new Date(e.timestamp).getTime() > sinceTime);
  }

  // Newest first
  events = events.reverse();

  const hasMore = events.length > limit;
  return { events: events.slice(0, limit), hasMore };
}
