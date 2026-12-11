import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AMBIENT_PRESET_IDS,
  WORLD_AMBIENT_TUNING,
  type AmbientPresetId,
} from '../../../../library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../library/sdk/spec/worldManifest';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { collectAmbientEmitters } from '../../src/compiler/world/village/ambient';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { inspectNativeSource } from '../../src/project/directory/source';
import {
  WORLD_AMBIENT_STD_MODULE,
  WORLD_IMPLICIT_STD_MODULES,
  WORLD_LOOK_STD_MODULE,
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
    const cx = Math.min(chunksPerAxis - 1, Math.max(0, Math.floor(x / chunkSize)));
    const cz = Math.min(chunksPerAxis - 1, Math.max(0, Math.floor(z / chunkSize)));
    const next = (counts.get(`${cx}_${cz}`) ?? 0) + 1;
    counts.set(`${cx}_${cz}`, next);
    if (next > max) max = next;
  }
  return max;
};

// 1. Canonical implicit world std modules and ambient module resolution.
const testAmbientModuleResolution = (): void => {
  assert.deepEqual(WORLD_IMPLICIT_STD_MODULES, [WORLD_LOOK_STD_MODULE, WORLD_AMBIENT_STD_MODULE]);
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
  const valid = baseManifest({
    archetypes: [],
    residents: [],
    ambientEmitters: [
      {
        preset: 'chimney_smoke',
        shape: 'point',
        position: [1, 2, 3],
        rateScale: 1,
        seed: 42,
        stageMask: 15,
        lightRef: 'town/house/hearth_1',
      },
      {
        preset: 'firefly',
        shape: 'box',
        min: [0, 1, 0],
        max: [10, 5, 10],
        rateScale: 1,
        seed: 7,
        stageMask: 8,
      },
      {
        preset: 'shore_mist',
        shape: 'surface',
        min: [0, 0, 0],
        max: [10, 3, 10],
        rateScale: 1,
        seed: 9,
        stageMask: 15,
      },
    ],
  });
  assert.equal(readWorldManifest(valid).id, 'wire_ambient');

  const badCases: readonly [string, Record<string, unknown>][] = [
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
            seed: 1,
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
            seed: 1,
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
            seed: 1,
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
          { preset: 'ember', shape: 'point', rateScale: 1, seed: 1, stageMask: 15 },
        ],
      },
    ],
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
            seed: 1,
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
  const totalCounts: Record<string, number> = {};
  for (const id of worlds) {
    const w = compileShowcaseWorld(id);
    const life = w.worldState.life;
    assert.ok(life, `${id} has worldState.life`);
    assert.equal('smoke' in life, false, `${id} has no legacy smoke field`);
    const emitters = life.ambientEmitters;
    assert.ok(emitters.length > 0, `${id} emits WorldAmbientEmitter entries`);

    const bytes = Buffer.byteLength(JSON.stringify(emitters), 'utf8');
    assert.ok(bytes <= 16384, `${id} ambientEmitters size ${bytes} B <= 16 KiB`);
    const chunkPeak = maxPerChunk(emitters, w.heightfield.chunkSize, w.heightfield.chunksPerAxis);
    assert.ok(
      chunkPeak <= WORLD_AMBIENT_TUNING.maxEmittersPerChunk,
      `${id} max emitters per chunk ${chunkPeak} <= ${WORLD_AMBIENT_TUNING.maxEmittersPerChunk}`,
    );

    const manifestJson = buildWorldManifestJson(w, [], false, []);
    readWorldManifest(JSON.parse(manifestJson));

    const counts = countByPreset(emitters);
    for (const [k, v] of Object.entries(counts)) totalCounts[k] = (totalCounts[k] ?? 0) + v;
    assert.ok((counts.sun_dust ?? 0) >= 1, `${id} emits sun_dust`);
    assert.ok((counts.rain ?? 0) >= 1, `${id} emits rain weather rule`);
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
      assert.ok((counts.snow ?? 0) >= 1, 'aethelgard emits snow');
    }
    if (id === 'metro_crossing') {
      assert.ok(
        (counts.fountain_mist ?? 0) >= 1 && (counts.splash ?? 0) >= 1,
        'metro emits fountain',
      );
    }
  }
  const requiredAcrossShowcase: readonly AmbientPresetId[] = [
    'hearth_flame',
    'ember',
    'chimney_smoke',
    'firefly',
    'sun_dust',
    'fountain_mist',
    'splash',
    'shore_mist',
    'rain',
    'snow',
  ];
  for (const preset of requiredAcrossShowcase) {
    assert.ok((totalCounts[preset] ?? 0) >= 1, `showcase worlds emit ${preset}`);
  }
  assert.ok(
    (totalCounts.leaf_fall ?? 0) + (totalCounts.petal_fall ?? 0) >= 1,
    'showcase emits leaf/petal',
  );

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

// 4. Per-chunk emitter cap boundary test.
const testPerChunkCapBoundary = (): void => {
  const { ambient } = resolveWorldAmbient('cap.ashfox', () => STD_AMBIENT_SOURCE);
  const w = compileShowcaseWorld('metro_crossing');
  const baseSettlement = w.settlements[0]!;
  const manyHearths = Array.from({ length: 20 }, (_, i) => ({
    id: `h_${i}`,
    asset: 'village_hearth' as const,
    kind: 'hearth',
    position: [16 + (i % 4), 10, 16 + Math.floor(i / 4)] as const,
    facingDeg: 0,
    scale: 1,
    emitsLight: true as const,
  }));
  const dense = {
    ...baseSettlement,
    village: { ...baseSettlement.village!, props: manyHearths },
  };
  const collected = collectAmbientEmitters({
    ambient,
    heightfield: w.heightfield,
    settlements: [dense],
    buildingsBySettlement: new Map(),
    sunShafts: [],
    weatherPresets: [],
  });
  const peak = maxPerChunk(collected, w.heightfield.chunkSize, w.heightfield.chunksPerAxis);
  assert.equal(peak, WORLD_AMBIENT_TUNING.maxEmittersPerChunk, 'dense chunk capped at spec limit');
};

testAmbientModuleResolution();
testWorldManifestClosedSchema();
testShowcaseWorldsAmbient();
testPerChunkCapBoundary();
console.log('ambientvfx tests ok');
