import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export const walk = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      return entry.isDirectory() ? walk(entryPath) : [entryPath];
    }),
  );
  return nested.flat();
};

export const exists = async (target) => {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
};

export const digestBytes = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

export const shortDigest = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 12);

export const attribute = (tag, name) =>
  tag.match(new RegExp(`\\s${name}="([^"]*)"`, 'u'))?.[1] ?? null;
