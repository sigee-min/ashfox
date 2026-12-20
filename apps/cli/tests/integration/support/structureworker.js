'use strict';
// Compiles one round-robin share of a world's imported structure GLBs off the main thread,
// from the world source alone, so it runs while the main thread compiles the world.
const path = require('node:path');
const { parentPort } = require('node:worker_threads');
require('../../../../../scripts/tests/tsRegister');
const { compileWorldSettlementStructures } = require('@ashfox/asset-build');
const {
  inspectNativeSource,
  parseWorldSource,
  waitForMeshoptEncoder,
} = require('@ashfox/engine-core');

parentPort.once('message', async ({ sourcePath, files, workspace, share, shares }) => {
  try {
    await waitForMeshoptEncoder();
    const sourceOf = (file) => files.find((f) => f.path === file)?.source;
    const unit = parseWorldSource(sourceOf(sourcePath), sourcePath);
    const imports = unit.entryImports
      .filter((imp) => imp.kind === 'structure')
      .filter((_, i) => i % shares === share);
    const ids = imports.flatMap((imp) => {
      const file = path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), imp.path));
      const parsed = inspectNativeSource(sourceOf(file), file);
      return parsed.kind === 'structure' ? [parsed.id] : [];
    });
    // This share as the settlement structures of a world that places each of them.
    const world = {
      source: { ...unit, entryImports: imports },
      settlements: [{ placements: ids.map((structure) => ({ structure })) }],
    };
    const glbs = compileWorldSettlementStructures(world, { sourcePath, files, workspace });
    parentPort.postMessage({ ok: true, glbs: [...glbs] });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error?.stack ?? error) });
  }
});
