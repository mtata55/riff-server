import fs from 'node:fs/promises';
import path from 'node:path';
import { getSpecDir } from './spec-store.js';
import type { VersionSnapshot } from '../models/types.js';

export async function saveVersion(specId: string, snapshot: VersionSnapshot): Promise<void> {
  const filePath = path.join(getSpecDir(specId), 'versions', `v${snapshot.version}.json`);
  await fs.writeFile(filePath, JSON.stringify(snapshot, null, 2));
}

export async function getVersion(specId: string, version: number): Promise<VersionSnapshot | null> {
  const filePath = path.join(getSpecDir(specId), 'versions', `v${version}.json`);
  try {
    const data = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(data) as VersionSnapshot;
  } catch {
    return null;
  }
}

export async function listVersions(
  specId: string,
  limit: number = 20,
  offset: number = 0
): Promise<{ versions: VersionSnapshot[]; hasMore: boolean }> {
  const versionsDir = path.join(getSpecDir(specId), 'versions');
  try {
    const files = await fs.readdir(versionsDir);
    const versionFiles = files
      .filter(f => /^v\d+\.json$/.test(f))
      .sort((a, b) => {
        const numA = parseInt(a.replace('v', '').replace('.json', ''));
        const numB = parseInt(b.replace('v', '').replace('.json', ''));
        return numB - numA; // newest first
      });

    const total = versionFiles.length;
    const sliced = versionFiles.slice(offset, offset + limit);

    const versions: VersionSnapshot[] = [];
    for (const file of sliced) {
      const data = await fs.readFile(path.join(versionsDir, file), 'utf-8');
      const snapshot = JSON.parse(data) as VersionSnapshot;
      // Return without content for list view
      versions.push({ ...snapshot, content: '' });
    }

    return { versions, hasMore: offset + limit < total };
  } catch {
    return { versions: [], hasMore: false };
  }
}

export async function getVersionCount(specId: string): Promise<number> {
  const versionsDir = path.join(getSpecDir(specId), 'versions');
  try {
    const files = await fs.readdir(versionsDir);
    return files.filter(f => /^v\d+\.json$/.test(f)).length;
  } catch {
    return 0;
  }
}
