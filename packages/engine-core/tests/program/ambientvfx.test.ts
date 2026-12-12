import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AMBIENT_PRESET_IDS, WORLD_AMBIENT_TUNING } from '../../../../library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../library/sdk/spec/worldManifest';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { pickWorldAmbientPresets } from '../../src/compiler/world/village/life';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { inspectNativeSource } from '../../src/project/directory/source';
import {
  WORLD_AMBIENCE_STD_MODULE,
  WORLD_AMBIENT_STD_MODULE,
  WORLD_IMPLICIT_STD_MODULES,
  CAMERA_STD_MODULE,
  WORLD_LOOK_STD_MODULE,
  WORLD_WATER_STD_MODULE,
  extractSourceImports,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { WorldInputError, parseWorldSource, worldSourceImports } from '../../src/project/world';
import { compileShowcaseWorld } from '../support/showworld';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_AMBIENT_PATH = virtualLibraryLogicalPath(WORLD_AMBIENT_STD_MODULE);
const STD_AMBIENT_SOURCE = fs.readFileSync(path.join(REPO_ROOT, STD_AMBIENT_PATH), 'utf8');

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
  assert.deepEqual(WORLD_IMPLICIT_STD_MODULES, [
    WORLD_LOOK_STD_MODULE,
    WORLD_AMBIENT_STD_MODULE,
    CAMERA_STD_MODULE,
    WORLD_WATER_STD_MODULE,
    WORLD_AMBIENCE_STD_MODULE,
  ]);
  const probeSrc = 'ashfox 1\nworld probe { terrain { size = 64u; chunk_size = 64u; seed = 1; } }';
  assert.ok(extractSourceImports(probeSrc).includes(WORLD_AMBIENT_STD_MODULE));
  assert.ok(
    inspectNativeSource(probeSrc, 'probe.ashfox').imports.includes(WORLD_AMBIENT_STD_MODULE),
  );
  assert.ok(
    worldSourceImports(parseWorldSource(probeSrc, 'probe.ashfox')).some(
      (i) => i.path === WORLD_AMBIENT_STD_MODULE,
    ),
  );

  const { ambient, modulePath } = resolveWorldAmbient('probe.ashfox', (p) =>
    p === STD_AMBIENT_PATH ? STD_AMBIENT_SOURCE : undefined,
  );
  assert.equal(modulePath, STD_AMBIENT_PATH);
  for (const id of AMBIENT_PRESET_IDS) {
    const spec = ambient.presets[id];
    assert.ok(spec && spec.spawnRate > 0 && spec.lifetime > 0, `preset ${id} resolved`);
  }
  assert.equal(ambient.structureChimneyPreset, 'chimney_smoke');
  assert.ok(ambient.propRules.village_hearth?.some((r) => r.preset === 'hearth_flame'));
  assert.ok(ambient.propRules.village_hearth?.some((r) => r.preset === 'ember'));
  assert.ok(ambient.propRules.village_fountain?.some((r) => r.preset === 'fountain_mist'));
  assert.ok(ambient.propRules.village_fountain?.some((r) => r.preset === 'splash'));

  // Fail-closed error paths: missing module, bad prop id, bad stage token.
  assert.throws(() => resolveWorldAmbient('probe.ashfox', () => undefined), WorldInputError);
  assert.throws(
    () =>
      resolveWorldAmbient('probe.ashfox', () =>
        STD_AMBIENT_SOURCE.replace('village_hearth:', 'nonexistent_prop_id:'),
      ),
    WorldInputError,
  );
  assert.throws(
    () =>
      resolveWorldAmbient('probe.ashfox', () =>
        STD_AMBIENT_SOURCE.replace(
          'stage_mask: string = "night";',
          'stage_mask: string = "midnight";',
        ),
      ),
    WorldInputError,
  );
};

// 2. Closed wire schema validation for WorldAmbientEmitter in worldManifest.ts.
const testWorldManifestClosedSchema = (): void => {
  const baseManifest = (life: Record<string, unknown>) => ({
    schemaVersion: 2,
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
  const { ambient } = resolveWorldAmbient('wire.ashfox', (p) =>
    p === virtualLibraryLogicalPath(WORLD_AMBIENT_STD_MODULE) ? STD_AMBIENT_SOURCE : undefined,
  );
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
    archetypes: [],
    residents: [],
    ambientPresets: validPresets,
    ambientEmitters: validEmitters,
  });
  assert.equal(readWorldManifest(valid).id, 'wire_ambient');

  const badCases: readonly [string, Record<string, unknown>][] = [
    ['missing ambient list', { archetypes: [], residents: [] }],
    ['missing ambientPresets', { archetypes: [], residents: [], ambientEmitters: validEmitters }],
    [
      'missing used preset',
      {
        archetypes: [],
        residents: [],
        ambientPresets: { firefly: validPresets.firefly },
        ambientEmitters: validEmitters,
      },
    ],
    [
      'unknown preset key',
      {
        archetypes: [],
        residents: [],
        ambientPresets: { ...validPresets, unknown_fx: validPresets.firefly },
        ambientEmitters: validEmitters,
      },
    ],
    [
      'unknown preset field',
      {
        archetypes: [],
        residents: [],
        ambientPresets: {
          ...validPresets,
          firefly: { ...validPresets.firefly, extraField: 1 },
        },
        ambientEmitters: validEmitters,
      },
    ],
    ['legacy smoke field', { archetypes: [], residents: [], smoke: [], ambientEmitters: [] }],
    [
      'unknown key',
      {
        archetypes: [],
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
        archetypes: [],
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
        archetypes: [],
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
        archetypes: [],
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
        archetypes: [],
        residents: [],
        ambientEmitters: [{ ...e, rateScale: 1, seed: 'invalid', stageMask: 15 }],
      },
    ]),
    [
      'box inverted bounds',
      {
        archetypes: [],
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

// 3. AC 2, AC 3, AC 4: Four showcase worlds fixture assertions, manifest size <= 16 KiB, cap, determinism.
const testShowcaseWorldsAmbient = (): void => {
  const worlds = [
    'thornhold_basin',
    'aethelgard_openworld',
    'frostspire_basin',
    'metro_crossing',
  ] as const;
  for (const id of worlds) {
    const w = compileShowcaseWorld(id);
    const life = w.worldState.life;
    assert.ok(life, `${id} has worldState.life`);
    assert.equal('smoke' in life, false, `${id} has no legacy smoke field`);
    const emitters = life.ambientEmitters;
    assert.ok(emitters.length > 0, `${id} emits WorldAmbientEmitter entries`);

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

    const props = [
      ...w.pois,
      ...w.settlements.flatMap((s) => s.village?.props ?? []),
      ...w.scatters,
    ];
    // These area counts are tied to the actual authored showcase terrain, not a union of worlds.
    const areaCounts = {
      thornhold_basin: [10, 27, 1, 7],
      aethelgard_openworld: [14, 19, 8, 6],
      frostspire_basin: [5, 16, 1, 5],
      metro_crossing: [0, 32, 5, 4],
    }[id];
    const counts = countByPreset(emitters);
    assert.deepEqual(
      ['firefly', 'leaf_fall', 'shore_mist', 'sun_dust'].map((preset) => counts[preset] ?? 0),
      areaCounts,
      `${id} biome/shaft volume counts`,
    );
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
    if (id === 'metro_crossing' || id === 'aethelgard_openworld') {
      assert.ok(
        w.scatters.some((p) => p.asset === 'blossom_maple'),
        `${id} has actual blossom trees`,
      );
      assert.ok((counts.petal_fall ?? 0) > 0, `${id} emits petals`);
    }
    assert.ok((counts.sun_dust ?? 0) >= 1, `${id} emits sun_dust`);
    assert.ok(presets.rain, `${id} projects rain preset for camera-local VFX`);
    if (id === 'thornhold_basin') {
      assert.ok((counts.chimney_smoke ?? 0) >= 8, 'thornhold emits chimney_smoke');
      assert.ok((counts.firefly ?? 0) >= 1, 'thornhold emits firefly');
      assert.ok(
        (counts.leaf_fall ?? 0) + (counts.petal_fall ?? 0) >= 1,
        'thornhold emits foliage fall',
      );
    }
    if (id === 'aethelgard_openworld') {
      assert.ok(
        (counts.hearth_flame ?? 0) >= 1 && (counts.ember ?? 0) >= 1,
        'aethelgard emits hearth',
      );
      assert.ok((counts.fountain_mist ?? 0) >= 1, 'aethelgard emits fountain_mist');
      assert.ok((counts.shore_mist ?? 0) >= 1, 'aethelgard emits shore_mist');
      assert.ok(presets.snow, 'aethelgard projects snow preset for camera-local VFX');
    }
    if (id === 'metro_crossing') {
      assert.ok(
        (counts.fountain_mist ?? 0) >= 1 && (counts.splash ?? 0) >= 1,
        'metro emits fountain',
      );
    }
  }
  // AC 4: Determinism across two independent compiles.
  const first = buildWorldManifestJson(compileShowcaseWorld('aethelgard_openworld'), [], false, []);
  const second = buildWorldManifestJson(
    compileShowcaseWorld('aethelgard_openworld'),
    [],
    false,
    [],
  );
  assert.equal(first, second, 'two compiles produce byte-identical manifests');
};

testAmbientModuleResolution();
testWorldManifestClosedSchema();
testShowcaseWorldsAmbient();
console.log('ambientvfx tests ok');
