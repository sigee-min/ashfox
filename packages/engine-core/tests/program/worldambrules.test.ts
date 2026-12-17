import assert from 'node:assert/strict';
import type { StructureGrid, StructureOpeningMeta } from '../../src/compiler/structure/contract';
import type { WorldCompiledSettlement } from '../../src/compiler/world/contract';
import { smokeBuilding } from '../support/ambient';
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
import {
  collectAmbienceEnclosures,
  carveBedAgainstEnclosures,
  enclosureIndexAt,
} from '../../src/compiler/world/village/ambientEnclosures';
import { indexEnclosures } from '../../src/compiler/world/village/enclosureIndex';
import { collectBoulevardBeds } from '../../src/compiler/world/village/ambientBeds';
import { sampleBoulevardGradeY } from '../../src/compiler/world/village/boulevard/frame';
import { environment } from '../../src/compiler/world/weather';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { ambienceBedContains } from '../../src/exports/worldSdk';
import { virtualLibrarySpecifierFromPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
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
    pois: [
      { name: 'hearth', asset: 'village_hearth', position: [1, 2, 3], facingDeg: 0, scale: 2 },
    ],
    scatters: [],
    rivers: [
      {
        id: 'zero',
        points: [
          [0, 0, 0],
          [1, 0, 1],
        ],
        maxFlow: 0,
        width: 1,
      },
    ],
    waterfalls: [],
    caves: [],
    animals: [
      {
        id: 'hen',
        settlement: 'village',
        yard: 'north',
        species: 'chicken',
        feed: 'peck',
        scale: 0.44,
        speedMps: 0.6,
        loops: [{ stages: ['noon'], points: [[1, 2, 3]], stops: [] }],
      },
      {
        id: 'cow',
        settlement: 'village',
        yard: 'south',
        species: 'cow',
        feed: 'graze',
        scale: 1.22,
        speedMps: 0.4,
        loops: [{ stages: ['noon'], points: [[3, 2, 1]], stops: [] }],
      },
    ],
    weatherPresets: [environment.profiles.snowstorm],
  };
  const ambience = collectAudioAmbience(input);
  return readWorldManifest(
    JSON.parse(buildWorldManifestJson({ ...world, ambience }, [], false, [])),
  ).ambience!;
};

const baseline = manifest((s) => s);
const changed = manifest((s) =>
  s
    .replace('[wind]; }; }; preset = WindOpen;', '[wind]; }; }; preset = NightWind;')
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
collectBoulevardBeds([flatRoad], rules, indexEnclosures([]), uncarved);
collectBoulevardBeds([flatRoad], rules, indexEnclosures([enclosure]), carved);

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
const original = STD_LOOK_LIBRARY.get('std/core/ambience/presets')!;
const assertRuleFailure = (source: string, token: string) => {
  const offset = source.lastIndexOf(token);
  assert.ok(offset > 0);
  assert.throws(
    () => resolveRules(() => source),
    (err) => {
      assert.ok(err instanceof WorldInputError);
      const diagnostic = err.diagnostics[0]!;
      assert.equal(diagnostic.code, 'world.syntax');
      assert.equal(diagnostic.location?.span?.start.offset, offset);
      return true;
    },
  );
};
const secondImport = 'import "std/sound/ambient/nature" as fire;';
assertRuleFailure(
  original.replace('as nature;', 'as fire;').replaceAll('nature.', 'fire.'),
  secondImport,
);
const aliased = resolveRules((s) =>
  s.replace('as nature;', 'as __proto__;').replaceAll('nature.', '__proto__.'),
);
assert.equal(aliased.presets.river_flow.layers[0]!.moduleSpecifier, 'std/sound/ambient/nature');
assert.equal(aliased.presets.hearth_fire.layers[0]!.moduleSpecifier, 'std/sound/ambient/fire');
assert.equal(Object.getPrototypeOf(aliased.imports), null);
const hearth = 'hearth_fire:0,0.6,0';
const flow = 'river_flow:polyline:6';
const area = 'farmyard:day,dusk';
for (const [valid, invalid] of [
  [
    hearth,
    ['0,,1', '0,  ,1', '0,1', '0,1,2,3', '0,Infinity,1', '0,1,2:extra'].map(
      (v) => 'hearth_fire:' + v,
    ),
  ],
  [flow, ['', '  ', '1e999', '-1', '0:extra'].map((v) => 'river_flow:polyline:' + v)],
  [area, ['farmyard:', 'farmyard:day:night', 'farmyard:day,', 'farmyard:day||night_wind:night']],
] as const) {
  for (const bad of invalid) assertRuleFailure(original.replace(valid, bad), '"' + bad + '"');
}
const river = original.slice(
  original.indexOf('export design RiverFlow'),
  original.indexOf('export design StreamBabble'),
);
assertRuleFailure(
  original.replace(river, river + river.replace('0.65', '0.4')),
  'export design RiverFlow',
);
const key = 'river_high_flow: string = "' + flow + '";';
assertRuleFailure(
  original.replace(key, key + '\n    ' + key.replace(':6', ':2')),
  'river_high_flow',
);
const assignment = key.replace(': string', '');
const untyped = original.replace(key, assignment);
assert.deepEqual(
  manifest(() => untyped),
  baseline,
);
assertRuleFailure(
  untyped.replace(assignment, assignment + '\n    ' + assignment.replace(':6', ':2')),
  'river_high_flow',
);
assertRuleFailure(
  original.replace(key, key + '\n    unknown: string = "river_flow:polyline:3";'),
  '"river_flow:polyline:3"',
);
assert.equal(rules.presets.river_flow.layers[0]!.gain, 0.65);
const zero = manifest((s) =>
  s.replace(hearth, 'hearth_fire:0,0,0').replace(flow, 'river_flow:polyline:0'),
);
const hearthPosition = (doc: typeof baseline) => {
  const emitter = doc.emitters.find((e) => e.preset === 'hearth_fire');
  assert.ok(emitter?.shape === 'point');
  return emitter.position;
};
assert.deepEqual(hearthPosition(baseline), [1, 3.2, 3]);
assert.deepEqual(hearthPosition(zero), [1, 2, 3]);
const riverPreset = (doc: typeof baseline) =>
  doc.emitters.find((e) => e.seed === 'water_river_zero')?.preset;
assert.equal(riverPreset(baseline), 'stream_babble');
assert.equal(riverPreset(zero), 'river_flow');

const localQueries = (remote: number) => {
  let reads = 0;
  const room = (x: number, span: number): WorldAmbienceEnclosure => ({
    ...enclosure,
    get min(): WorldAmbienceEnclosure['min'] {
      reads++;
      return [x - span, 0, -span];
    },
    max: [x + span, 4, span],
  });
  const index = indexEnclosures([
    room(0, 4),
    room(0, 2),
    room(0, 2),
    ...Array.from({ length: remote }, (_, i) => room(64 + i * 32, 3)),
  ]);
  reads = 0;
  assert.equal(enclosureIndexAt(index, [2, 4, 2]), 1);
  assert.equal(enclosureIndexAt(index, [-4, 0, -4]), 0);
  assert.equal(enclosureIndexAt(index, [0, 5, 0]), -1);
  assert.equal(reads, 9);
  const pieces = carveBedAgainstEnclosures(
    { min: [-12, 0, -12], max: [12, 6, 12], clipPlanes: [] },
    index,
  );
  assert.deepEqual(pieces, [
    { min: [-12, 0, -12], max: [-4.1, 6, 12] },
    { min: [4.1, 0, -12], max: [12, 6, 12] },
    { min: [-4.1, 0, -12], max: [4.1, 6, -4.1] },
    { min: [-4.1, 0, 4.1], max: [4.1, 6, 12] },
  ]);
  return reads;
};
assert.equal(localQueries(256), localQueries(0));

// A world-spanning tunnel must remain searchable at both extremes alongside fine room bins.
const tunnel: WorldAmbienceEnclosure = {
  ...enclosure,
  min: [-1_000_000, -4, -1_000_000],
  max: [1_000_000, 8, 1_000_000],
};
const roomInside: WorldAmbienceEnclosure = { ...enclosure, min: [-2, 0, -2], max: [2, 4, 2] };
const mixed = indexEnclosures([tunnel, roomInside]);
assert.equal(enclosureIndexAt(mixed, tunnel.min), 0);
assert.equal(enclosureIndexAt(mixed, tunnel.max), 0);
assert.equal(enclosureIndexAt(mixed, [0, 1, 0]), 1);
assert.equal(enclosureIndexAt(mixed, [1_000_001, 1, 0]), -1);
assert.deepEqual(mixed.query({ minX: -1, maxX: 1, minZ: -1, maxZ: 1 }), [tunnel, roomInside]);
assert.deepEqual(
  carveBedAgainstEnclosures(
    {
      min: [999_980, 0, 999_980],
      max: [1_000_000, 4, 1_000_000],
      clipPlanes: [],
    },
    mixed,
  ),
  [],
);

const repeatedRooms = (count: number) => {
  const base = smokeBuilding('house', 0, 'inn', 0);
  let visits = 0;
  const door: StructureOpeningMeta = {
    kind: 'door',
    wall: 'north',
    room: 'a',
    from: [0, 0, 0],
    to: [0, 1, 0],
  };
  const shared = { ...door, connectsRooms: ['a', 'b'] as const };
  const openings = new Proxy(
    [door, shared, shared, { ...door, kind: 'window' as const, room: 'b' }],
    {
      get(target, key, receiver) {
        if (typeof key === 'string' && Number.isInteger(Number(key))) visits++;
        return Reflect.get(target, key, receiver);
      },
    },
  );
  const grid: StructureGrid = {
    ...base.grid,
    openings,
    rooms: ['b', 'a'].map((name, i) => ({
      name,
      kind: 'room',
      acousticSpace: 'stone_hall',
      enclosed: true,
      from: [i * 2, 0, 0],
      to: [i * 2 + 1, 1, 1],
    })),
  };
  const buildings = Array.from({ length: count }, (_, i) => ({
    ...base,
    grid,
    placement: {
      ...base.placement,
      alias: 'house' + i,
      position: [i * 64, 10, 0] as const,
      facingDeg: ([0, 90, 180, 270] as const)[i % 4]!,
    },
  }));
  const settlement: WorldCompiledSettlement = {
    name: 'fixtures',
    at: [0, 0],
    safeZone: 2,
    radius: 128,
    padElevation: 10,
    placements: buildings.map((b) => b.placement),
  };
  const { enclosures, firstByBuilding } = collectAmbienceEnclosures(
    [settlement],
    new Map([['fixtures', buildings]]),
    [],
  );
  assert.equal(visits, openings.length);
  assert.equal(enclosures.length, count * 2);
  for (const { placement } of buildings) {
    const key = 'fixtures/' + placement.alias;
    const first = firstByBuilding.get(key)!;
    assert.deepEqual(
      enclosures.slice(first, first + 2).map((e) => [e.id, e.openness, e.adjacent]),
      [
        [key + '/a', 0.09, [first + 1]],
        [key + '/b', 0.04, [first]],
      ],
    );
  }
};
repeatedRooms(2);
repeatedRooms(64);

console.log('world ambience rules and shore geometry ok');
