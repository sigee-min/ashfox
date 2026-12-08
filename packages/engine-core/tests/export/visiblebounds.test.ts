import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { adaptProjectForExport } from '../../src/export/adapter';
import { computeMinecraftVisibleBounds } from '../../src/export/minecraft/visibleBounds';
import { exportMinecraftBedrock } from '../../src/export/targets/bedrock/exporter';
import { exportGeckoLib5 } from '../../src/export/targets/geckolib5/exporter';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

// Capture the pre-change target bytes for a shared, rotated chain and a sibling
// branch. One bone factors out common inflation and the other uses cube inflation.
const source = VALID_ASSET_SOURCE.replace(
  '      bone root {',
  `      bone root {
        bone arm {
          pivot = (1u, 4u, 0u); rotation = (0deg, 0deg, 25deg);
          cube upper { origin = (-2u, 4u, -2u); size = (4u, 4u, 4u); inflate = 0.5u; surface = skin.body; }
          bone wrist {
            pivot = (2u, 8u, 0u); rotation = (0deg, 20deg, 0deg);
            cube palm { origin = (0u, 8u, -2u); size = (4u, 4u, 4u); inflate = 1u;
              pivot = (1u, 9u, 0u); rotation = (15deg, 0deg, 0deg); surface = skin.body; }
            cube cuff { origin = (-2u, 12u, -2u); size = (4u, 4u, 4u); inflate = -0.5u; surface = skin.body; }
          }
          bone tip {
            cube finger { origin = (4u, 6u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
          }
        }`,
);
const project = exportProject(source, 'visible-bounds');
const targets = [
  [
    'bedrock',
    exportMinecraftBedrock,
    'ecc77f76af416fa21f1cccf01b33214ce6f8d88f910618a5148d448d8b1ffa0e',
  ],
  [
    'geckolib5',
    exportGeckoLib5,
    '34e3897fced079093fbb2d532041e3212fcb44fe7d45e52a571ea341c5671041',
  ],
] as const;
for (const [target, exportActor, expectedHash] of targets) {
  const document = adaptProjectForExport(project.document, {
    target,
    namespace: 'demo',
    modelPath: 'bounds',
  });
  const geometry = exportActor(document, project.build).files.find(
    (file) => file.role === 'geometry',
  );
  assert.ok(geometry?.kind === 'json', target);
  const hash = createHash('sha256').update(geometry.text).digest('hex');
  assert.equal(hash, expectedHash, target);
}

// Adding these two half-ULP distances separately keeps the radius at 8.
// Summing the distances first would push the visible width up to two blocks.
const halfUlp = 2 ** -50;
assert.deepEqual(
  computeMinecraftVisibleBounds([
    {
      name: 'tip',
      parent: 'joint',
      rotation: [0, 1, 0],
      pivot: [2 * halfUlp, 0, 0],
      cubes: [{ origin: [8 + 2 * halfUlp, 0, 0], size: [0, 0, 0] }],
    },
    { name: 'base', rotation: [1, 0, 0] },
    { name: 'joint', parent: 'base', rotation: [0, 0, 1], pivot: [halfUlp, 0, 0] },
  ]),
  { width: 1, height: 2, offset: [0, 0, 0] },
);

// Child-first emission order and a cube pair at every level expose repeated
// ancestry work. Count distance calculations instead of timing this test.
type BoundsBone = Parameters<typeof computeMinecraftVisibleBounds>[0][number];
const depth = 4096;
const deepRig = Array.from({ length: depth }, (_, level): BoundsBone => ({
  name: `bone_${level}`,
  ...(level === 0 ? {} : { parent: `bone_${level - 1}` }),
  pivot: [0, level, 0],
  rotation: [0, 0, 15],
  cubes: [
    { origin: [0, level, 0], size: [1, 1, 1] },
    { origin: [1, level, 0], size: [1, 1, 1] },
  ],
})).reverse();
const hypot = Math.hypot;
let distanceCalls = 0;
Math.hypot = (...values) => {
  distanceCalls += 1;
  assert.ok(distanceCalls < depth * 18, 'one distance per rotated bone and cube corner');
  return hypot(...values);
};
try {
  assert.deepEqual(computeMinecraftVisibleBounds(deepRig), {
    width: 513,
    height: 514,
    offset: [0, 0, 0],
  });
} finally {
  Math.hypot = hypot;
}
