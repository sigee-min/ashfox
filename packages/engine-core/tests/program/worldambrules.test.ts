import assert from 'node:assert/strict';
import { AMBIENT_STAGE_BITS } from '../../../../packages/library/sdk/spec/ambient';
import type {
  WorldAmbienceBed,
  WorldAmbienceEnclosure,
} from '../../../../packages/library/sdk/spec/ambience';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';
import {
  collectAudioAmbience,
  type AmbienceCollectInput,
} from '../../src/compiler/world/village/ambientAudio';
import { collectBoulevardBeds } from '../../src/compiler/world/village/ambientBeds';
import { sampleBoulevardGradeY } from '../../src/compiler/world/village/boulevard/frame';
import { WORLD_WEATHER_PRESETS } from '../../src/compiler/world/weather';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { ambienceBedContains } from '../../src/exports/worldSdk';
import { virtualLibrarySpecifierFromPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook, STD_LOOK_LIBRARY } from '../support/look';

const FILE = 'shores.ashfox';
const world = compileWithStdLook(
  parseWorldSource(
    `ashfox 1
world shores {
  terrain { size = 256u; chunk_size = 64u; seed = 7; }
  boulevard test_road {
    from = (-35, 0); to = (35, 0); lanes = 6; lane_width = 3.25;
    median = planted; median_width = 3; sidewalk_width = 5.5;
    tree_pitch = 9; crossings = [35]; frontage_setback = 1.5;
  }
  boulevard diagonal_road {
    from = (-80, -80); to = (80, 80); lanes = 6; lane_width = 3.25;
    median = planted; median_width = 3; sidewalk_width = 5.5;
    tree_pitch = 9; crossings = [35]; frontage_setback = 1.5;
  }
}
`,
    FILE,
  ),
);

const shoreMask = (cells: readonly (readonly [number, number])[]) => {
  const mask = new Uint8Array(81);
  for (const [x, z] of cells) mask[z * 9 + x] = 1;
  return mask;
};

const masks = {
  lakeMask: shoreMask([
    [2, 2],
    [3, 2],
    [2, 3],
    [3, 3],
  ]),
  oceanMask: shoreMask([
    [0, 1],
    [0, 2],
    [0, 6],
    [0, 7],
  ]),
};

const resolveRules = (edit: (source: string) => string) =>
  resolveWorldAmbience(FILE, (logicalPath) => {
    const spec = virtualLibrarySpecifierFromPath(logicalPath);
    const source = spec ? STD_LOOK_LIBRARY.get(spec) : undefined;
    return source && spec === 'std/core/ambience/presets' ? edit(source) : source;
  }).ambience;

const manifest = (edit: (source: string) => string) => {
  const heightfield = {
    ...world.heightfield,
    size: 8,
    chunkSize: 4,
    chunksPerAxis: 2,
    chunkQuads: 4,
    cellSize: 1,
    gridSize: 9,
    seaLevel: 0,
    waterLevel: new Float32Array(81).fill(2),
  };
  const input: AmbienceCollectInput = {
    ambience: resolveRules(edit),
    heightfield,
    shoreMasks: masks,
    settlements: [],
    boulevards: world.boulevards,
    buildingsBySettlement: new Map(),
    pois: [],
    scatters: [],
    rivers: [],
    waterfalls: [],
    caves: [],
    animals: [
      {
        id: 'hen',
        settlement: 'village',
        yard: 'north',
        species: 'chicken',
        loops: [{ stages: ['noon'], points: [[1, 2, 3]], stops: [] }],
      },
      {
        id: 'cow',
        settlement: 'village',
        yard: 'south',
        species: 'cow',
        loops: [{ stages: ['noon'], points: [[3, 2, 1]], stops: [] }],
      },
    ],
    weatherPresets: [WORLD_WEATHER_PRESETS.snowstorm],
  };
  const ambience = collectAudioAmbience(input);
  return readWorldManifest(
    JSON.parse(buildWorldManifestJson({ ...world, ambience }, [], false, [])),
  ).ambience!;
};

const baseline = manifest((s) => s);
const changed = manifest((s) =>
  s
    .replace('wind: string = "wind_open"', 'wind: string = "night_wind"')
    .replace(
      'area_farmyard: string = "farmyard:day,dusk"',
      'area_farmyard: string = "forest_birds:night"',
    )
    .replace(
      'area_boulevard: string = "street_traffic:day,dusk,night"',
      'area_boulevard: string = "cbd_hum:dawn"',
    )
    .replace('lake_lap:polyline', 'lake_lap:box')
    .replace('ocean_surf:polyline', 'ocean_surf:point'),
);

const findWeather = (doc: typeof baseline) => doc.beds.find((bed) => bed.region === 'weather:wind');
assert.equal(findWeather(baseline)?.preset, 'wind_open');
assert.equal(findWeather(baseline)?.gainScale, 1);
assert.equal(findWeather(changed)?.preset, 'night_wind');
const farm = (doc: typeof baseline) => doc.emitters.filter(({ seed }) => seed.startsWith('farm_'));
assert.deepEqual(
  farm(baseline).map(({ preset }) => preset),
  ['farmyard', 'farmyard'],
);
assert.deepEqual(
  farm(changed).map(({ preset, stageMask }) => [preset, stageMask]),
  Array.from({ length: 2 }, () => ['forest_birds', AMBIENT_STAGE_BITS.night]),
);
const boulevard = (doc: typeof baseline) =>
  doc.beds.find(({ region }) => region === 'boulevard:test_road');
assert.equal(boulevard(baseline)?.preset, 'street_traffic');
assert.equal(boulevard(changed)?.preset, 'cbd_hum');
assert.equal(boulevard(changed)?.stageMask, AMBIENT_STAGE_BITS.dawn);

const road = world.boulevards.find(({ name }) => name === 'test_road');
assert.ok(road);
const flatRoad = {
  ...road,
  gradeProfile: road.gradeProfile.map(({ station }) => ({ station, y: 0 })),
};
const boundary = flatRoad.gradeProfile[Math.floor(flatRoad.gradeProfile.length / 2)]!;
const boundaryX = flatRoad.from[0] + boundary.station;
const frontageZ = Math.max(...flatRoad.frontage.polylines.map(([point]) => point[1]));
const enclosure: WorldAmbienceEnclosure = {
  id: 'frontage_room',
  min: [boundaryX - 2, 0, frontageZ - 2],
  max: [boundaryX + 2, 4, frontageZ + 2],
  space: 'stone_hall',
  openness: 0,
  adjacent: [],
};
const rules = resolveRules((s) => s);
const uncarved: WorldAmbienceBed[] = [];
const carved: WorldAmbienceBed[] = [];
collectBoulevardBeds([flatRoad], rules, [], uncarved);
collectBoulevardBeds([flatRoad], rules, [enclosure], carved);

for (const x of [boundaryX - 1, boundaryX + 1]) {
  const indoors = [x, 2, frontageZ - 1] as const;
  assert.ok(uncarved.some((bed) => ambienceBedContains(bed, indoors)));
  assert.ok(
    carved.some((bed) => ambienceBedContains(bed, [x, 2, 0])),
    'a partial frontage cut keeps the centerline covered on both sides of a grade boundary',
  );
  assert.ok(carved.every((bed) => !ambienceBedContains(bed, indoors)));
}

const diagonal = world.boulevards.find(({ name }) => name === 'diagonal_road');
assert.ok(diagonal);
const diagonalBeds = baseline.beds.filter(({ region }) => region === 'boulevard:diagonal_road');
const centerY = sampleBoulevardGradeY(diagonal.gradeProfile, diagonal.length / 2);
assert.ok(diagonalBeds.some((bed) => ambienceBedContains(bed, [2, centerY + 2, -2])));
assert.ok(
  diagonalBeds.every((bed) => !ambienceBedContains(bed, [-70, centerY + 2, 70])),
  'a point inside the old bounds but far from the diagonal road is outside the bed',
);
const nearFrontage = [-13.25, centerY + 2, 13.25] as const;
assert.ok(
  diagonalBeds.some(({ min, max }) =>
    nearFrontage.every((value, axis) => value >= min[axis]! && value <= max[axis]!),
  ),
  'the point beside the frontage lies inside a grade segment’s axis-aligned limits',
);
assert.ok(diagonalBeds.every((bed) => !ambienceBedContains(bed, nearFrontage)));
assert.ok(
  diagonalBeds.every((bed) => !ambienceBedContains(bed, [0, centerY + 11, 0])),
  'bed height is measured above the local grade',
);

const lake = baseline.emitters.filter(({ preset }) => preset === 'lake_lap');
assert.equal(lake.length, 1);
assert.ok(lake[0]?.shape === 'polyline');
const lakePath = lake[0].points;
assert.deepEqual(lakePath[0], lakePath[lakePath.length - 1], 'lake shore forms a closed contour');
for (const [x, y, z] of lakePath) {
  assert.equal(y, 2);
  assert.equal(Math.max(Math.abs(x + 1.5), Math.abs(z + 1.5)), 1);
}
const shore = baseline.emitters.filter(({ preset }) => preset === 'ocean_surf');
assert.equal(shore.length, 2, 'disconnected shore samples have separate paths');
for (const emitter of shore) {
  assert.ok(emitter.shape === 'polyline');
  const zs = emitter.points.map(([, , z]) => z);
  assert.ok(Math.max(...zs) < 0 || Math.min(...zs) > 0, 'shore never crosses the dry gap');
  assert.ok(emitter.points.every(([x, y]) => x >= -4 && x <= -3.5 && y === 0));
}
assert.equal(changed.emitters.find(({ preset }) => preset === 'lake_lap')?.shape, 'box');
assert.ok(
  changed.emitters
    .filter(({ preset }) => preset === 'ocean_surf')
    .every(({ shape }) => shape === 'point'),
);
console.log('world ambience rules and shore geometry ok');
