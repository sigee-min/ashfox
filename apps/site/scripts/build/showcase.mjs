import { cp, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { collectDirectoryFiles } = require('../../../../scripts/shared');

const SHOWCASE_CREATURE_SLUGS = ['griffin', 'fox', 'goblin'];

export const copyCompiledShowcaseGlbs = async ({ repoRoot, outputRoot }) => {
  await Promise.all(
    SHOWCASE_CREATURE_SLUGS.map((slug) =>
      cp(
        path.join(repoRoot, `dist/landing/${slug}.glb`),
        path.join(outputRoot, `showcase/${slug}.glb`),
      ),
    ),
  );
};

// Publish source showcase without generated output or internal model snapshots.
export const copyNativeSources = async (repoRoot, outputRoot, relative) => {
  const entries = collectDirectoryFiles(path.join(repoRoot, relative), {
    extensions: ['.ashfox'],
    exactNames: ['.ashfoxworkspace'],
  });
  await Promise.all(
    entries.map(async ({ relative: rel, fullPath }) => {
      const destination = path.join(outputRoot, relative, rel);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(fullPath, destination);
    }),
  );
};
