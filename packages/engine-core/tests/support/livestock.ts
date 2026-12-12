import fs from 'node:fs';
import path from 'node:path';

export const livestockEntries = ['chicken', 'flock_bird'].map((name) => ({
  name,
  path: `livestock/${name}.ashfox`,
}));

export const livestockImports = livestockEntries
  .map((entry) => `  import "../models/${entry.path}" as ${entry.name};`)
  .join('\n');

export const livestockFiles = livestockEntries.map((entry) => ({
  path: `assets/models/${entry.path}`,
  source: fs.readFileSync(
    path.resolve(__dirname, '../../../../showcase/assets/models', entry.path),
    'utf8',
  ),
}));
