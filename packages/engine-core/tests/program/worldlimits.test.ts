import assert from 'node:assert/strict';
import { compileWorld } from '../../src/compiler/world';
import { chunkLodBlockSizes } from '../../src/export/targets/gltf/world/worldBorder';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_TERRAIN_SIZE_MAX, worldHorizonStep } from '../../src/project/world/limits';

// World budgets are owned by project/world/limits.ts: a source beyond them fails at parse
// time with a world.syntax diagnostic naming the field, instead of exhausting the build worker.
const world = (terrain: string, extra = ''): string =>
  `ashfox 1\nworld probe {\n  outputs = [glb];\n  terrain {\n${terrain}\n  }\n${extra}\n}\n`;

const rejects = (source: string, expected: RegExp): void => {
  assert.throws(
    () => parseWorldSource(source, 'probe.ashfox'),
    (error: unknown) =>
      error instanceof WorldInputError &&
      error.detail.code === 'world.syntax' &&
      expected.test(error.detail.expected),
    expected.source,
  );
};

assert.equal(WORLD_TERRAIN_SIZE_MAX, 2048);
// 4096u was accepted before and its 256x256-column horizon exhausted the 512 MB worker.
rejects(world('size = 4096u; chunk_size = 256u;'), /terrain size in \[64, 2048\]/);
parseWorldSource(world('size = 2048u; chunk_size = 256u;'), 'probe.ashfox');
// Heightfield and LOD0 column budgets.
rejects(world('size = 1024u; chunk_size = 64u; chunk_quads = 128;'), /at most 1025 samples/);
rejects(world('size = 2048u; chunk_size = 64u;'), /at most 1024 columns per axis/);
parseWorldSource(world('size = 1024u; chunk_size = 64u;'), 'probe.ashfox');

// Every authored height shares one closed range.
const region = (elevation: string): string =>
  `region peak { landform = ridged_spire; at = (0, 0); radius = 80; elevation = ${elevation}; }`;
rejects(world('size = 256u;', region('5000')), /region elevation in \[-512, 512\]/);
rejects(world('size = 256u; sea_level = 9000;'), /sea_level in \[-512, 512\]/);
rejects(world('size = 256u; ocean_floor = -9000;'), /ocean_floor in \[-512, 512\]/);
rejects(
  world('size = 256u;', 'settlement hold { at = (0, 0); flatten { elevation = 800; } }'),
  /settlement elevation in \[-512, 512\]/,
);
rejects(
  world('size = 256u;', 'landmark spire { kind = monolith; at = (0, 0); elevation = 600; }'),
  /landmark elevation in \[-512, 512\]/,
);

// The horizon downsamples with `layerM = step`, so tall worlds cut risers at the horizon step
// rather than per 1 m block layer and geometry stays bounded by column count.
const tall = compileWorld(parseWorldSource(world('size = 512u;', region('512')), 'tall.ashfox'));
const step = worldHorizonStep(tall.heightfield.size);
const cols = tall.heightfield.size / step;
const half = -tall.heightfield.size * 0.5;
const horizon = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step, {
  downsample: {
    mode: 'min',
    layerM: tall.heightfield.size / cols,
    baseStepM: chunkLodBlockSizes(tall.heightfield)[0]!,
  },
});
const fullDetail = buildVoxelRegionMesh(tall, half, half, tall.heightfield.size, step);
const quads = (mesh: typeof horizon): number => mesh.terrain.indices.length / 6;
// One top quad plus at most eight horizon-step riser quads in four directions per column.
assert.ok(quads(horizon) <= cols * cols * 9, `horizon quads ${quads(horizon)} exceed column bound`);
assert.ok(
  quads(horizon) <= quads(fullDetail),
  'downsampled horizon must not exceed un-downsampled risers',
);
console.log('world limits: size/grid/column/height budgets and per-run horizon risers ok');
