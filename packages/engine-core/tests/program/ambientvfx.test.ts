import { testClimates } from '../support/look';
import { dressingSource } from '../support/fixtures';
import {
  cameraSpec,
  lookSpec,
  ambientSpec,
  ambienceSpec,
  waterSpec,
  INDEX_SOURCE,
  INDEX_PATH,
  STD_INDEX,
} from '../support/defaults';
import assert from 'node:assert/strict';
import { STD_LOOK_LIBRARY } from '../support/look';
import { effectRules, WORLD_AMBIENT_TUNING } from '../../../../packages/library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { compileBiomesAndSplatmap } from '../../src/compiler/world/biome';
import { compileLivingWorldState } from '../../src/compiler/world/worldState';
import { testBridgeProfiles, testWorldAmbience, testWorldAmbient } from '../support/look';
import { pickWorldAmbientPresets } from '../../src/compiler/world/village/ambient';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { inspectNativeSource } from '../../src/project/directory/source';
import { WorldInputError, parseWorldSource, worldSourceImports } from '../../src/project/world';
import { compileShowcaseWorld } from '../support/showworld';
import { showcaseEntryNames } from '../support/showcasecache';
import { district } from '../support/district';
import { linkedRooms, streamProbe } from '../support/acoustic';
import { extractSourceImports, virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
const STD_AMBIENT_PATH = virtualLibraryLogicalPath(ambientSpec);
const STD_AMBIENT_SOURCE = STD_LOOK_LIBRARY.get(ambientSpec)!;
const countByPreset = (
  emitters: readonly WorldAmbientEmitter[],
): Readonly<Record<string, number>> => {
  const counts: Record<string, number> = {};
  for (const e of emitters) counts[e.preset] = (counts[e.preset] ?? 0) + 1;
  return counts;
};
const maxPerChunk = (
  emitters: readonly WorldAmbientEmitter[],
  chunkSize: number,
  chunksPerAxis: number,
): number => {
  const counts = new Map<string, number>();
  let max = 0;
  for (const e of emitters) {
    const x = e.position ? e.position[0] : (e.min![0] + e.max![0]) * 0.5;
    const z = e.position ? e.position[2] : (e.min![2] + e.max![2]) * 0.5;
    const cx = Math.min(
      chunksPerAxis - 1,
      Math.max(0, Math.floor((x + (chunkSize * chunksPerAxis) / 2) / chunkSize)),
    );
    const cz = Math.min(
      chunksPerAxis - 1,
      Math.max(0, Math.floor((z + (chunkSize * chunksPerAxis) / 2) / chunkSize)),
    );
    const next = (counts.get(`${cx}_${cz}`) ?? 0) + 1;
    counts.set(`${cx}_${cz}`, next);
    if (next > max) max = next;
  }
  return max;
};
// 1. Canonical implicit world std modules and ambient module resolution.
const testAmbientModuleResolution = (): void => {
  assert.deepEqual(extractSourceImports(INDEX_SOURCE), [
    lookSpec,
    ambientSpec,
    cameraSpec,
    waterSpec,
    ambienceSpec,
    'std/world/flora/plants',
    'std/world/tree/species',
    'std/world/natural/families',
    'std/world/kit/civil',
    'std/world/biome/terrain',
    'std/world/cave/profiles',
    'std/world/theme/settlements',
    'std/world/dressing/kits',
    'std/world/dressing/fixtures',
    'std/world/surface/terrain',
    'std/world/surface/structure',
  ]);
  const probeSrc = 'ashfox 1\nworld probe { terrain { size = 64u; chunk_size = 64u; seed = 1; } }';
  assert.ok(extractSourceImports(probeSrc).includes(STD_INDEX));
  assert.ok(inspectNativeSource(probeSrc, 'probe.ashfox').imports.includes(STD_INDEX));
  assert.ok(
    worldSourceImports(parseWorldSource(probeSrc, 'probe.ashfox')).some(
      (i) => i.path === STD_INDEX,
    ),
  );
  const { ambient, modulePath } = resolveWorldAmbient('probe.ashfox', (p) =>
    p === INDEX_PATH
      ? INDEX_SOURCE
      : (dressingSource(p) ?? (p === STD_AMBIENT_PATH ? STD_AMBIENT_SOURCE : undefined)),
  );
  assert.equal(modulePath, STD_AMBIENT_PATH);
  for (const id of Object.keys(effectRules) as (keyof typeof effectRules)[]) {
    const spec = ambient.presets[id];
    assert.ok(spec && spec.spawnRate > 0 && spec.lifetime > 0, `preset ${id} resolved`);
  }
  assert.equal(ambient.structureChimneyPreset, 'chimney_smoke');
  assert.ok(ambient.propRules.village_hearth?.some((r) => r.preset === 'hearth_flame'));
  assert.ok(ambient.propRules.village_hearth?.some((r) => r.preset === 'ember'));
  assert.ok(ambient.propRules.village_fountain?.some((r) => r.preset === 'fountain_mist'));
  assert.ok(ambient.propRules.village_fountain?.some((r) => r.preset === 'splash'));
  // Fail-closed error paths: missing module, bad prop id, bad stage token.
  assert.throws(
    () =>
      resolveWorldAmbient('probe.ashfox', (lookup) =>
        lookup === INDEX_PATH ? INDEX_SOURCE : dressingSource(lookup),
      ),
    WorldInputError,
  );
  assert.throws(
    () =>
      resolveWorldAmbient('probe.ashfox', (lookup) =>
        lookup === INDEX_PATH
          ? INDEX_SOURCE
          : (dressingSource(lookup) ??
            STD_AMBIENT_SOURCE.replace('village_hearth:', 'nonexistent_prop_id:')),
      ),
    WorldInputError,
  );
  assert.throws(
    () =>
      resolveWorldAmbient('probe.ashfox', (lookup) =>
        lookup === INDEX_PATH
          ? INDEX_SOURCE
          : (dressingSource(lookup) ??
            STD_AMBIENT_SOURCE.replace('stages = [night];', 'stages = [midnight];')),
      ),
    WorldInputError,
  );
};
// 2. Closed wire schema validation for WorldAmbientEmitter in worldManifest.ts.
const testWorldManifestClosedSchema = (): void => {
  const baseManifest = (life: Record<string, unknown>) => ({
    schemaVersion: 1,
    id: 'wire_ambient',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    seaLevel: 0,
    heightMin: 0,
    heightMax: 16,
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 4,
      spacing: 16,
      decodeMin: 0,
      decodeMax: 16,
    },
    chunks: [{ cx: 0, cz: 0 }],
    worldState: { defaultStage: 'noon', timeStages: [], life },
  });
  const ambient = testWorldAmbient('wire.ashfox');
  const validEmitters = [
    {
      preset: 'chimney_smoke' as const,
      shape: 'point' as const,
      position: [1, 2, 3] as const,
      rateScale: 1,
      seed: 'seed_42',
      radius: 0.35,
      stageMask: 15,
      lightRef: 'town/house/hearth_1',
    },
    {
      preset: 'firefly' as const,
      shape: 'box' as const,
      min: [0, 1, 0] as const,
      max: [10, 5, 10] as const,
      rateScale: 1,
      seed: 'seed_7',
      stageMask: 8,
    },
    {
      preset: 'shore_mist' as const,
      shape: 'surface' as const,
      min: [0, 0, 0] as const,
      max: [10, 3, 10] as const,
      rateScale: 1,
      seed: 'seed_9',
      stageMask: 15,
    },
  ];
  const validPresets = pickWorldAmbientPresets(ambient, validEmitters);
  const valid = baseManifest({
    residentModels: [],
    residents: [],
    ambientPresets: validPresets,
    ambientEmitters: validEmitters,
  });
  assert.equal(readWorldManifest(valid).id, 'wire_ambient');

  const badCases: readonly [string, Record<string, unknown>][] = [
    ['missing ambient list', { residentModels: [], residents: [] }],
    [
      'missing ambientPresets',
      { residentModels: [], residents: [], ambientEmitters: validEmitters },
    ],
    [
      'missing used preset',
      {
        residentModels: [],
        residents: [],
        ambientPresets: { firefly: validPresets.firefly },
        ambientEmitters: validEmitters,
      },
    ],
    [
      'unknown preset key',
      {
        residentModels: [],
        residents: [],
        ambientPresets: { ...validPresets, unknown_fx: validPresets.firefly },
        ambientEmitters: validEmitters,
      },
    ],
    [
      'unknown preset field',
      {
        residentModels: [],
        residents: [],
        ambientPresets: {
          ...validPresets,
          firefly: { ...validPresets.firefly, extraField: 1 },
        },
        ambientEmitters: validEmitters,
      },
    ],
    ['legacy smoke field', { residentModels: [], residents: [], smoke: [], ambientEmitters: [] }],
    [
      'unknown key',
      {
        residentModels: [],
        residents: [],
        ambientEmitters: [
          {
            preset: 'chimney_smoke',
            shape: 'point',
            position: [1, 2, 3],
            rateScale: 1,
            seed: 'seed_1',
            stageMask: 15,
            extra: true,
          },
        ],
      },
    ],
    [
      'invalid preset',
      {
        residentModels: [],
        residents: [],
        ambientEmitters: [
          {
            preset: 'magic_dust',
            shape: 'point',
            position: [1, 2, 3],
            rateScale: 1,
            seed: 'seed_1',
            stageMask: 15,
          },
        ],
      },
    ],
    [
      'stageMask out of range',
      {
        residentModels: [],
        residents: [],
        ambientEmitters: [
          {
            preset: 'firefly',
            shape: 'point',
            position: [1, 2, 3],
            rateScale: 1,
            seed: 'seed_1',
            stageMask: 16,
          },
        ],
      },
    ],
    [
      'point missing position',
      {
        residentModels: [],
        residents: [],
        ambientEmitters: [
          {
            preset: 'ember',
            shape: 'point',
            rateScale: 1,
            seed: 'seed_1',
            stageMask: 15,
          },
        ],
      },
    ],
    ...[
      { preset: 'firefly', shape: 'box', min: [0, 0, 0] },
      {
        preset: 'firefly',
        shape: 'box',
        min: [0, 0, 0],
        max: [1, 1, 1],
        position: [0, 0, 0],
      },
      { preset: 'ember', shape: 'point', position: [0, 0, 0], min: [0, 0, 0] },
      { preset: 'chimney_smoke', shape: 'point', position: [0, 0, 0] },
      { preset: 'ember', shape: 'point', position: [0, 0, 0], radius: 1 },
    ].map((e): [string, Record<string, unknown>] => [
      'invalid geometry',
      {
        residentModels: [],
        residents: [],
        ambientEmitters: [{ ...e, rateScale: 1, seed: 'invalid', stageMask: 15 }],
      },
    ]),
    [
      'box inverted bounds',
      {
        residentModels: [],
        residents: [],
        ambientEmitters: [
          {
            preset: 'firefly',
            shape: 'box',
            min: [10, 0, 0],
            max: [5, 4, 4],
            rateScale: 1,
            seed: 'seed_1',
            stageMask: 8,
          },
        ],
      },
    ],
  ];
  for (const [label, life] of badCases) {
    assert.throws(() => readWorldManifest(baseManifest(life)), /World manifest:/, label);
  }
};

type World = ReturnType<typeof compileShowcaseWorld>;
const testClimatePresence = (world: World) => {
  const flat = new Float32Array(4);
  const climates = new Uint8Array(4).fill(testClimates.indexOf('volcanic'));
  const heightfield = {
    ...world.heightfield,
    climates: new Proxy(world.heightfield.climates, {
      get() {
        throw new Error('ambient selection reread the climate grid');
      },
    }),
  };
  const shoreMasks = { lakeMask: new Uint8Array(), oceanMask: new Uint8Array() };
  const features = { rivers: [], waterfalls: [], shoreMasks, boulevards: [] };
  const grid = [testBridgeProfiles, flat, flat, flat, climates, flat, flat, flat, 2, 1, 0] as const;
  const presets = () => {
    const bio = compileBiomesAndSplatmap(...grid);
    const { worldState } = compileLivingWorldState(
      world.look,
      testWorldAmbient('probe.ashfox'),
      testWorldAmbience('probe.ashfox'),
      { fixtures: world.fixtures, heightfield, settlements: [], bridges: [] },
      [],
      [],
      [],
      { presentClimates: bio.presentClimates, ...features },
    );
    return worldState.weatherPresets.map((row) => row.preset);
  };
  assert.deepEqual(presets(), ['clear', 'ashfall']);
  climates[3] = testClimates.indexOf('tropical');
  assert.deepEqual(presets(), ['clear', 'rain', 'ashfall']);
  climates.reverse();
  assert.deepEqual(presets(), ['clear', 'rain', 'ashfall']);
};

const assertAmbient = (w: World) => {
  const id = w.id;
  const life = w.worldState.life;
  if (life) assert.equal('smoke' in life, false, id);
  const emitters = life?.ambientEmitters ?? [];
  const bytes = Buffer.byteLength(JSON.stringify(emitters), 'utf8');
  assert.equal(
    new Set(emitters.map((e) => e.seed)).size,
    emitters.length,
    `${id} unique emitter seeds`,
  );
  assert.ok(bytes <= 16384, `${id} ambientEmitters size ${bytes} B <= 16 KiB`);
  const chunkPeak = maxPerChunk(emitters, w.heightfield.chunkSize, w.heightfield.chunksPerAxis);
  assert.ok(
    chunkPeak <= WORLD_AMBIENT_TUNING.maxEmittersPerChunk,
    `${id} max emitters per chunk ${chunkPeak} <= ${WORLD_AMBIENT_TUNING.maxEmittersPerChunk}`,
  );

  const manifestJson = buildWorldManifestJson(w, [], false, []);
  readWorldManifest(JSON.parse(manifestJson));

  const counts = countByPreset(emitters);

  assertWeather(w, counts);
  assertPropEmitters(w, counts, emitters);
  return counts;
};

type Counts = ReturnType<typeof countByPreset>;
const assertWeather = (w: World, counts: Counts) => {
  const id = w.id;
  // Camera-local weather precipitation replaces legacy world-space rain/snow box emitters (#807);
  // authored presets remain projected in `ambientPresets` for the runtime weather controller.
  assert.equal(counts.rain ?? 0, 0, `${id} emits no world-space rain box emitter`);
  assert.equal(counts.snow ?? 0, 0, `${id} emits no world-space snow box emitter`);
  const presets = w.worldState.life?.ambientPresets ?? {};
  for (const [kind, preset] of [
    ['rain', 'rain'],
    ['snow', 'snow'],
  ] as const) {
    const hasKind = w.worldState.weatherPresets.some(
      (p) => p.precipKind === kind && p.precipIntensity > 0,
    );
    assert.equal(Boolean(presets[preset]), hasKind, `${id} projects ${preset} weather preset`);
  }
};
const assertPropEmitters = (
  w: World,
  counts: Counts,
  emitters: Parameters<typeof countByPreset>[0],
) => {
  const id = w.id;
  const props = [...w.pois, ...w.settlements.flatMap((s) => s.village?.props ?? []), ...w.scatters];
  const hearths = props.filter((p) => p.asset === 'village_hearth').length;
  const fountains = props.filter((p) => p.asset === 'village_fountain').length;
  assert.equal(counts.hearth_flame ?? 0, hearths, `${id} authored/generated hearth count`);
  assert.equal(counts.ember ?? 0, hearths, `${id} ember count`);
  assert.equal(counts.fountain_mist ?? 0, fountains, `${id} fountain count`);
  assert.equal(counts.splash ?? 0, fountains, `${id} splash count`);
  // Preserve the original 64u showcase regions across streaming grid changes.
  const { size } = w.heightfield;
  const region = (v: number) => Math.floor((v + size / 2) / 64);
  const flowerRegions = new Set(
    props
      .filter((p) =>
        [
          'blossom_maple',
          'orchard_tree',
          'village_garden',
          'stone_planter',
          'flower_trough',
        ].includes(p.asset),
      )
      .map((p) => [region(p.position[0]), region(p.position[2])].join()),
  );
  const petals = emitters.flatMap((e) =>
    e.preset === 'petal_fall' && e.shape === 'box'
      ? [[region(e.min[0]), region(e.min[2])].join()]
      : [],
  );
  assert.deepEqual(petals.sort(), [...flowerRegions].sort(), `${id} flower regions`);
};

const testShowcaseWorldsAmbient = () => {
  const expected: Readonly<Record<string, Counts>> = {
    dawn_salt_flats: { firefly: 1, shore_mist: 4 },
    floating_orchard: { leaf_fall: 4, petal_fall: 4, shore_mist: 4 },
    geothermal_terraces: {},
    lantern_harbor: { leaf_fall: 2, shore_mist: 4 },
    monsoon_canal: { shore_mist: 1 },
  };
  for (const id of showcaseEntryNames('worlds')) {
    const world = compileShowcaseWorld(id);
    assert.deepEqual(assertAmbient(world), expected[id], id);
    const manifest = buildWorldManifestJson(world, [], false, []);
    assert.equal(manifest, buildWorldManifestJson(compileShowcaseWorld(id), [], false, []), id);
  }
  const plaza = district();
  testClimatePresence(plaza);
  const town = assertAmbient(plaza);
  assert.ok((town.chimney_smoke ?? 0) >= 8);
  assert.ok((town.sun_dust ?? 0) > 0);
  assert.ok((town.fountain_mist ?? 0) > 0 && (town.splash ?? 0) > 0);
  const stream = assertAmbient(streamProbe());
  assert.ok((stream.hearth_flame ?? 0) > 0 && (stream.ember ?? 0) > 0);
  const court = linkedRooms();
  const flowers = assertAmbient(court);
  assert.ok(court.scatters.some((p) => p.asset === 'blossom_maple'));
  assert.ok((flowers.petal_fall ?? 0) > 0);
  const first = buildWorldManifestJson(court, [], false, []);
  const second = buildWorldManifestJson(linkedRooms(), [], false, []);
  assert.equal(first, second, 'two compiles produce byte-identical manifests');
};

testAmbientModuleResolution();
testWorldManifestClosedSchema();
testShowcaseWorldsAmbient();
console.log('ambientvfx tests ok');
