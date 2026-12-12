import fs from 'node:fs';
import path from 'node:path';

const models = [
  path.resolve(__dirname, '../../../../showcase/assets/models/livestock/chicken.ashfox'),
  path.resolve(__dirname, '../../../../showcase/assets/models/livestock/flock_bird.ashfox'),
];

const modelPath = (file: string) => `livestock/${path.basename(file)}`;

export const livestockEntries = models.map((file) => ({
  name: path.basename(file, '.ashfox'),
  path: modelPath(file),
}));

export const livestockImports = livestockEntries
  .map((entry) => `  import "../models/${entry.path}" as ${entry.name};`)
  .join('\n');

export const livestockFiles = models.map((file) => ({
  path: `assets/models/${modelPath(file)}`,
  source: fs.readFileSync(file, 'utf8'),
}));
