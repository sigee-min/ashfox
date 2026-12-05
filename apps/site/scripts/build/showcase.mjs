import { cp, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

const SHOWCASE_CREATURE_SLUGS = ['griffin', 'fox', 'goblin'];

export const copyCompiledShowcaseGlbs = async ({ repoRoot, outputRoot }) => {
  for (const slug of SHOWCASE_CREATURE_SLUGS) {
    await cp(
      path.join(repoRoot, `dist/landing/${slug}.glb`),
      path.join(outputRoot, `showcase/${slug}.glb`),
    );
  }
};

// Publish source showcase without generated output or internal model snapshots.
export const copyNativeSources = async (repoRoot, outputRoot, relative) => {
  for (const entry of await readdir(path.join(repoRoot, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (
      entry.isDirectory() &&
      !['dist', 'build', 'exports', '.ashfox', '.ashfox-cache', 'node_modules'].includes(entry.name)
    ) {
      await copyNativeSources(repoRoot, outputRoot, child);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ashfox') || entry.name === '.ashfoxworkspace')
    ) {
      const destination = path.join(outputRoot, child);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(path.join(repoRoot, child), destination);
    }
  }
};
