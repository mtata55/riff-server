import { nanoid } from 'nanoid';

export function generateSpecId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = nanoid(4);
  return `${slug}-${suffix}`;
}

export function generateId(prefix: string): string {
  return `${prefix}-${nanoid(6)}`;
}
