import { lookSpec } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AMBIENT_STAGE_BITS } from '../../../../packages/library/sdk/spec/ambient';
import {
  LOOK_ANCHOR_STAGES,
  type LookAnchorStage,
} from '../../../../packages/library/sdk/spec/look';
import { readResolvedLook } from '../../../../packages/library/sdk/spec/lookWire';
import { isWorldTimeStage } from '../../../../packages/library/sdk/spec/timeStages';
import {
  WORLD_MANIFEST_SCHEMA_VERSION,
  WORLD_TIME_STAGES,
  readWorldManifest,
  type WorldTimeStage,
} from '../../../../packages/library/sdk/spec/worldManifest';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource } from '../../src/project/world';
import { expressionFields, testWorldLook } from '../support/look';

const world = parseWorldSource(
  `ashfox 1
world prism {
  import "./prism.ashfox" as spectrum;
  terrain { size = 64u; chunk_size = 64u; seed = 2; }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
  look { preset = spectrum.PrismVeil; sun_elevation = 37deg; }
}`,
  'entry.ashfox',
);
const source = expressionFields(
  fs
    .readFileSync(
      path.resolve(__dirname, '../../../..', 'packages', virtualLibraryLogicalPath(lookSpec)),
      'utf8',
    )
    .replaceAll(' : look_preset', '')
    .replace('export design SunlitVoxel', 'export design PrismVeil'),
);
const resolveAnchor = (name: string) =>
  testWorldLook(
    world,
    'entry.ashfox',
    new Map([
      [
        'prism.ashfox',
        source.replace('anchor_stage: string = "noon";', `anchor_stage: string = "${name}";`),
      ],
    ]),
  );
const manifest = (defaultStage: unknown, timeStages: readonly unknown[]) => ({
  schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
  id: 'prism',
  size: 64,
  chunkSize: 64,
  chunksPerAxis: 1,
  seaLevel: 0,
  heightMin: 0,
  heightMax: 1,
  heightBin: {
    layout: 'column_top_u16',
    samplesPerAxis: 65,
    spacing: 1,
    decodeMin: 0,
    decodeMax: 1,
  },
  chunks: [{ cx: 0, cz: 0 }],
  worldState: { defaultStage, timeStages },
});

const expectedStages = ['dawn', 'noon', 'golden_hour', 'night'] as const;
const anchors: typeof expectedStages = LOOK_ANCHOR_STAGES satisfies readonly WorldTimeStage[];
const stages: typeof expectedStages = WORLD_TIME_STAGES satisfies readonly LookAnchorStage[];
const first: 'dawn' = WORLD_TIME_STAGES[0];
const count: 4 = LOOK_ANCHOR_STAGES.length;
assert.equal(first, anchors[0]);
assert.equal(count, stages.length);
assert.strictEqual(anchors, stages);
assert.deepEqual(stages, expectedStages);
assert.equal(AMBIENT_STAGE_BITS.day, 3);
assert.equal(AMBIENT_STAGE_BITS.dusk, 4);
assert.equal(AMBIENT_STAGE_BITS.all, 15);
assert.deepEqual(
  stages.map((name) => AMBIENT_STAGE_BITS[name]),
  [1, 2, 4, 8],
);
for (const [index, stage] of stages.entries()) {
  assert.ok(isWorldTimeStage(stage));
  const look = resolveAnchor(stage);
  assert.equal(look.anchorStage, stage);
  const decoded = readResolvedLook(JSON.parse(JSON.stringify(look)));
  assert.deepEqual(decoded, look);
  const cycle = deriveTimeStages(decoded);
  assert.deepEqual(
    cycle.map((entry) => entry.stage),
    stages,
  );
  assert.equal(cycle[index].sunElevationDeg, 37);
  assert.equal(cycle[index].fogDensity, look.fog.density);
  const doc = manifest(stage, cycle);
  assert.deepEqual(readWorldManifest(JSON.parse(JSON.stringify(doc))), doc);
}

const valid = resolveAnchor('night');
for (const invalid of ['day', 'dusk', 'all', 'twilight', 'NOON', 'night ', '', null, 0]) {
  assert.equal(isWorldTimeStage(invalid), false);
  if (typeof invalid === 'string') assert.throws(() => resolveAnchor(invalid), /anchor_stage/);
  assert.throws(() => readResolvedLook({ ...valid, anchorStage: invalid }), /anchorStage/);
  assert.throws(() => readWorldManifest(manifest(invalid, [])), /defaultStage/);
  assert.throws(
    () => readWorldManifest(manifest('night', [{ stage: 'night' }, { stage: invalid }])),
    /timeStages\[1\]/,
  );
}
