import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStandaloneWorkspace, type DirectoryFile } from '@ashfox/engine-core';
import { planWorkspaceExecution } from '../../../../../packages/asset-build/src/node/entryPlan';

export const materialPath = 'library/std/sprite/tile/flora.ashfox';
export const source = `ashfox 1
sprite short_grass {
  import "std/sprite/tile/flora" as flora;
  profile = item;
  canvas = (64px, 64px);
  ellipse leaf { cx = 31px; cy = 35px; rx = 14px; ry = 22px; material = flora.biome_leaf; shade { form = round; light = top_left; contrast = 2; } }
  outline rim { mode = sel_out; strength = 1; inner_rim = true; }
}`;
export const other = {
  path: 'assets/sprites/flora/other.ashfox',
  source: source.replace('short_grass', 'other'),
};

export const planWorld = (root: string, files: readonly DirectoryFile[]) => {
  const entries = [{ name: 'reply_world', path: 'reply_world.ashfox' }];
  if (files.some((file) => file.path === other.path))
    entries.push({ name: 'other', path: other.path });
  const { configJson: configuration, directoryWorkspace: config } = buildStandaloneWorkspace({
    entries,
    filePaths: files.map((file) => file.path),
  });
  const plan = planWorkspaceExecution(
    {
      root,
      input: path.join(root, '.ashfoxworkspace'),
      hash: 'fixture',
      configuration,
      config,
      files,
    },
    { enabled: true, directory: root, fingerprint: 'flora' },
  );
  return plan.entries.find((entry) => entry.kind === 'world')!;
};

export const withFloraRoot = async (run: (root: string) => Promise<void>): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-flora-'));
  try {
    await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
