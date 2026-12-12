import { fixtureModelPath, propSource } from './propmodel';
export const livestockEntries = ['chicken', 'flock_bird'].map((name) => ({
  name,
  path: fixtureModelPath(name),
}));
export const livestockImports = livestockEntries
  .map((entry) => `  import "../models/${entry.path}" as ${entry.name};`)
  .join('\n');

export const livestockFiles = livestockEntries.map(({ name, path }) => ({
  path: `assets/models/${path}`,
  source: propSource(name),
}));
