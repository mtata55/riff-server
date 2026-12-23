import lockfile from 'proper-lockfile';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function withSpecLock<T>(specDir: string, fn: () => Promise<T>): Promise<T> {
  // Ensure the directory exists for locking
  await fs.mkdir(specDir, { recursive: true });

  const lockfilePath = path.join(specDir, '.lock');
  // Create the lockfile target if it doesn't exist
  try {
    await fs.writeFile(lockfilePath, '', { flag: 'wx' });
  } catch {
    // File already exists, that's fine
  }

  const release = await lockfile.lock(lockfilePath, {
    retries: {
      retries: 5,
      factor: 2,
      minTimeout: 50,
      maxTimeout: 2000,
    },
    stale: 10000,
  });

  try {
    return await fn();
  } finally {
    await release();
  }
}
