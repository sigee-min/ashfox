import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateSoundQuality,
  formatSoundGateFailure,
  renderSpaceImpulseResponse,
  type SoundProduct,
} from '@ashfox/audio-core';
import {
  AMBIENCE_PRESET_IDS,
  AMBIENCE_REVERB_SPACES,
  ambienceCrossfadeAlpha,
  ambienceDistanceGain,
  ambienceVoicePriority,
  crossEnclosureOcclusion,
  outdoorBedOcclusion,
  projectPointToPolyline,
  type AmbiencePresetId,
  type AmbienceReverbSpace,
  type WorldAmbiencePresetWire,
  type WorldAmbienceWire,
} from '../../../../library/sdk/spec/ambience';
import { LOOK_QUALITY_TIERS } from '../../../../library/sdk/spec/look';
import { compileGamePack } from '../../../asset-build/src/packs/game/compile';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import type { Artifact, CatalogAsset } from '../../../asset-build/src/bundle/contract';
import {
  ambienceReverbAssetId,
  compileAmbienceSoundAssets,
} from '../../src/compiler/world/ambienceAssets';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import {
  WORLD_AMBIENCE_STD_MODULE,
  WORLD_IMPLICIT_STD_MODULES,
  extractSourceImports,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { parseWorldSource, worldSourceImports } from '../../src/project/world';
import { STD_LOOK_LIBRARY } from '../support/look';
import { compileShowcaseWorld } from '../support/showworld';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_FILES = new Map<string, string>(
  [...STD_LOOK_LIBRARY.entries()].map(([spec, src]) => [virtualLibraryLogicalPath(spec), src]),
);
const readStd = (logicalPath: string): string | undefined => STD_FILES.get(logicalPath);

const assertNear = (actual: number, expected: number, tol: number, label: string): void => {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} (+/-${tol}), got ${actual}`,
  );
};

// 1. std/core/ambience/presets resolves all 22 seed presets + all 5 attach rule groups.
const testAmbienceModuleAndSounds = (): void => {
  assert.ok(WORLD_IMPLICIT_STD_MODULES.includes(WORLD_AMBIENCE_STD_MODULE));
  const probe = 'ashfox 1\nworld p { terrain { size = 64u; chunk_size = 64u; seed = 1; } }';
  assert.ok(extractSourceImports(probe).includes(WORLD_AMBIENCE_STD_MODULE));
  assert.ok(
    worldSourceImports(parseWorldSource(probe, 'p.ashfox')).some(
      (i) => i.path === WORLD_AMBIENCE_STD_MODULE,
    ),
  );

  const { ambience, modulePath } = resolveWorldAmbience('p.ashfox', readStd);
  assert.equal(modulePath, virtualLibraryLogicalPath(WORLD_AMBIENCE_STD_MODULE));
  assert.equal(Object.keys(ambience.presets).length, 22);
  for (const id of AMBIENCE_PRESET_IDS) {
    const preset = ambience.presets[id];
    assert.ok(preset && preset.layers.length > 0, `seed preset ${id}`);
  }
  assert.ok(Object.keys(ambience.propRules).length >= 2, 'PropRules present');
  assert.ok(Object.keys(ambience.structureSpaceRules).length === 3, 'StructureRules spaces');
  assert.ok(Object.keys(ambience.structureRoleRules).length >= 3, 'StructureRules roles');
  assert.ok(Object.keys(ambience.biomeRules).length >= 8, 'AreaRules biomes');
  assert.ok(Object.keys(ambience.waterRules).length >= 4, 'WaterRules present');
  assert.ok(Object.keys(ambience.weatherRules).length >= 2, 'WeatherRules present');

  const allPresets: Partial<Record<AmbiencePresetId, WorldAmbiencePresetWire>> = {};
  for (const id of AMBIENCE_PRESET_IDS) {
    allPresets[id] = {
      layers: ambience.presets[id].layers.map((l) => ({
        sound: l.sound,
        gain: l.gain,
        innerRadius: l.innerRadius,
        outerRadius: l.outerRadius,
        stageMask: l.stageMask,
        rainCoupling: l.rainCoupling,
        windCoupling: l.windCoupling,
        ...(l.intervalS ? { intervalS: l.intervalS } : {}),
      })),
    };
  }
  const allReverb: Partial<Record<AmbienceReverbSpace, string>> = {};
  for (const space of AMBIENCE_REVERB_SPACES) allReverb[space] = ambienceReverbAssetId(space);
  const fullWire: WorldAmbienceWire = {
    emitters: [],
    enclosures: [],
    beds: [],
    presets: allPresets,
    reverb: allReverb,
  };
  const compiled = compileAmbienceSoundAssets(fullWire, ambience, readStd);
  const compiledAgain = compileAmbienceSoundAssets(fullWire, ambience, readStd);
  assert.equal(compiledAgain.length, compiled.length, 'deterministic sound count');
  for (let i = 0; i < compiled.length; i += 1) {
    assert.equal(compiledAgain[i]!.id, compiled[i]!.id);
    assert.equal(compiledAgain[i]!.sounds.length, compiled[i]!.sounds.length);
    for (let v = 0; v < compiled[i]!.sounds.length; v += 1) {
      assert.deepEqual(
        compiledAgain[i]!.sounds[v]!.wav,
        compiled[i]!.sounds[v]!.wav,
        `byte-identical wav ${compiled[i]!.id}[${v}]`,
      );
    }
  }
  const byId = new Map(compiled.map((entry) => [entry.id, entry.sounds]));
  const qualityFailures: string[] = [];
  for (const id of AMBIENCE_PRESET_IDS) {
    for (const layer of ambience.presets[id].layers) {
      const sounds = byId.get(layer.sound);
      assert.ok(sounds && sounds.length > 0, `compiled sound ${layer.sound} for ${id}`);
      const audit = evaluateSoundQuality(sounds);
      if (!audit.passed) qualityFailures.push(formatSoundGateFailure(layer.sound, audit));
      const expectedPlayback = layer.intervalS === undefined ? 'loop' : 'oneshot';
      for (const s of sounds) {
        assert.equal(s.sample_rate, 48000);
        assert.equal(s.playback.kind, expectedPlayback);
      }
    }
  }
  assert.deepEqual(qualityFailures, [], qualityFailures.join('\n'));
  for (const space of AMBIENCE_REVERB_SPACES) {
    const ir = byId.get(ambienceReverbAssetId(space));
    assert.ok(ir && ir.length === 1, `reverb IR ${space}`);
    assert.deepEqual(
      ir[0]!.wav,
      renderSpaceImpulseResponse(space).wav,
      `deterministic IR ${space}`,
    );
  }
};

// 2. Golden mixer math vectors + LOOK_QUALITY_TIERS.ambientVoicesMax.
const testMixerVectorsAndTiers = (): void => {
  assert.deepEqual(
    {
      ultra: LOOK_QUALITY_TIERS.ultra.ambientVoicesMax,
      high: LOOK_QUALITY_TIERS.high.ambientVoicesMax,
      balanced: LOOK_QUALITY_TIERS.balanced.ambientVoicesMax,
      mobile: LOOK_QUALITY_TIERS.mobile.ambientVoicesMax,
    },
    { ultra: 48, high: 32, balanced: 24, mobile: 12 },
  );
  const vectors = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'library/sdk/spec/ambience.vectors.json'), 'utf8'),
  );
  const tol: number = vectors.tolerance;
  for (const v of vectors.distanceGain) {
    assertNear(
      ambienceDistanceGain(v.distanceM, v.innerRadiusM, v.outerRadiusM),
      v.expected,
      tol,
      `distanceGain(${v.distanceM})`,
    );
  }
  for (const v of vectors.polylineProjection) {
    const got = projectPointToPolyline(v.point, v.points);
    assertNear(got.distance, v.expected.distance, tol, 'polyline.distance');
    assert.equal(got.segmentIndex, v.expected.segmentIndex);
    assertNear(got.t, v.expected.t, tol, 'polyline.t');
    got.closest.forEach((c, i) => assertNear(c, v.expected.closest[i], tol, `closest[${i}]`));
  }
  for (const v of vectors.outdoorBedOcclusion) {
    const got = outdoorBedOcclusion(v.openness);
    assertNear(got.gainDb, v.expected.gainDb, tol, 'outdoorBed.gainDb');
    assertNear(got.gain, v.expected.gain, tol, 'outdoorBed.gain');
    assertNear(got.lowPassHz, v.expected.lowPassHz, tol * 100, 'outdoorBed.lowPassHz');
  }
  for (const v of vectors.crossEnclosureOcclusion) {
    const got = crossEnclosureOcclusion(v.listenerEnclosure, v.emitterEnclosure, v.enclosures);
    assertNear(got.gainDb, v.expected.gainDb, tol, 'crossEnc.gainDb');
    assertNear(got.gain, v.expected.gain, tol, 'crossEnc.gain');
    assertNear(got.lowPassHz, v.expected.lowPassHz, tol * 100, 'crossEnc.lowPassHz');
  }
  for (const v of vectors.crossfadeAlpha) {
    assertNear(
      ambienceCrossfadeAlpha(v.dtSeconds, v.crossfadeSeconds),
      v.expected,
      tol,
      'crossfadeAlpha',
    );
  }
  for (const v of vectors.voicePriority) {
    assertNear(ambienceVoicePriority(v.input), v.expected, tol, 'voicePriority');
  }
};

const SHOWCASE_WORLDS = [
  'thornhold_basin',
  'frostspire_basin',
  'aethelgard_openworld',
  'cbd_towers',
  'cbd_boulevard',
  'metro_crossing',
] as const;

const assertEnclosureAndBedInvariants = (worldId: string, amb: WorldAmbienceWire): void => {
  for (let i = 0; i < amb.enclosures.length; i += 1) {
    const enc = amb.enclosures[i]!;
    assert.ok(enc.openness >= 0 && enc.openness <= 1, `${worldId} ${enc.id} openness`);
    for (const j of enc.adjacent) {
      assert.ok(amb.enclosures[j]!.adjacent.includes(i), `${worldId} symmetric adj ${i}<->${j}`);
    }
  }
  for (const bed of amb.beds) {
    for (const enc of amb.enclosures) {
      const overlaps =
        bed.min[0] <= enc.max[0] &&
        bed.max[0] >= enc.min[0] &&
        bed.min[1] <= enc.max[1] &&
        bed.max[1] >= enc.min[1] &&
        bed.min[2] <= enc.max[2] &&
        bed.max[2] >= enc.min[2];
      assert.ok(!overlaps, `${worldId} bed ${bed.seed} must not overlap enclosure ${enc.id}`);
    }
  }
};

const assertRoleEnclosures = (amb: WorldAmbienceWire): void => {
  const byId = new Map(amb.enclosures.map((e) => [e.id, e]));
  const taproom = byId.get('thornhold/hold_inn/taproom');
  const snug = byId.get('thornhold/hold_inn/snug');
  const chapelTower = byId.get('thornhold/chapel/tower_base');
  const chapelNave = byId.get('thornhold/chapel/nave');
  const smithy = byId.get('thornhold/hold_forge/smithy');
  assert.ok(taproom && taproom.space === 'timber_room' && taproom.openness > 0, 'tavern taproom');
  assert.ok(snug && snug.space === 'small_chamber' && snug.openness > 0, 'tavern snug');
  assert.ok(
    chapelTower && chapelTower.space === 'stone_hall' && chapelTower.openness > 0,
    'chapel',
  );
  assert.ok(chapelNave && chapelNave.openness > 0, 'chapel nave');
  assert.ok(smithy && smithy.space === 'stone_hall' && smithy.openness > 0, 'forge smithy');
  assert.ok(taproom.adjacent.length > 0, 'tavern rooms link adjacently');
  assert.ok(smithy.adjacent.length > 0, 'forge rooms link adjacently');
};

// 3. Every showcase world compiles an ambience section from rules alone.
const testAllShowcaseWorlds = (): {
  readonly thornhold: ReturnType<typeof compileShowcaseWorld>;
  readonly manifestJson: string;
  readonly amb: WorldAmbienceWire;
} => {
  const shapes = { point: 0, box: 0, polyline: 0 };
  const allPresets = new Set<string>();
  let thornhold!: ReturnType<typeof compileShowcaseWorld>;
  let manifestJson = '';
  let thornholdAmb!: WorldAmbienceWire;
  for (const id of SHOWCASE_WORLDS) {
    const w = compileShowcaseWorld(id);
    const json = buildWorldManifestJson(w, [], false, []);
    const parsed = readWorldManifest(JSON.parse(json));
    assert.ok(parsed.ambience, `${id} manifest carries ambience`);
    const amb = parsed.ambience;
    assert.ok(amb.emitters.length > 0 && amb.enclosures.length > 0 && amb.beds.length > 0, id);
    assert.ok(amb.reverb && Object.keys(amb.reverb).length > 0, `${id} reverb map`);
    for (const e of amb.emitters) {
      shapes[e.shape] += 1;
      allPresets.add(e.preset);
    }
    for (const b of amb.beds) allPresets.add(b.preset);
    assertEnclosureAndBedInvariants(id, amb);
    if (id === 'thornhold_basin') {
      thornhold = w;
      manifestJson = json;
      thornholdAmb = amb;
      assertRoleEnclosures(amb);
    }
  }
  assert.ok(shapes.point > 0 && shapes.box > 0 && shapes.polyline > 0, 'all 3 emitter shapes');
  for (const required of [
    'river_flow',
    'ocean_surf',
    'hearth_fire',
    'plaza_crowd',
    'fountain_splash',
    'tavern_murmur',
    'chapel_hush',
    'forge',
    'street_traffic',
    'cbd_hum',
    'room_tone_stone_hall',
    'room_tone_timber_room',
    'room_tone_small_chamber',
  ]) {
    assert.ok(allPresets.has(required), `showcase worlds emit preset ${required}`);
  }
  return { thornhold, manifestJson, amb: thornholdAmb };
};

// 4. Closed wire fail-closed rejection + deterministic game pack emission.
const testWorldManifestAndPack = async (): Promise<void> => {
  const { thornhold: world, manifestJson, amb } = testAllShowcaseWorlds();

  // Hard-cut fail-closed rejections.
  const baseDoc = JSON.parse(manifestJson) as Record<string, unknown>;
  const legacyKey = ['sound', 'Zones'].join('');
  const withLegacy = structuredClone(baseDoc) as {
    worldState: { life: Record<string, unknown> };
  };
  withLegacy.worldState.life[legacyKey] = [];
  assert.throws(() => readWorldManifest(withLegacy), /World manifest:/, 'rejects retired field');

  const withUnknownAmb = structuredClone(baseDoc) as { ambience: Record<string, unknown> };
  withUnknownAmb.ambience.bogus = 1;
  assert.throws(() => readWorldManifest(withUnknownAmb), /World manifest:/, 'rejects unknown key');

  const withDangling = structuredClone(baseDoc) as {
    ambience: { presets: Record<string, unknown> };
  };
  const firstPreset = Object.keys(withDangling.ambience.presets)[0]!;
  delete withDangling.ambience.presets[firstPreset];
  assert.throws(() => readWorldManifest(withDangling), /World manifest:/, 'rejects missing preset');

  const withOverlappingBed = structuredClone(baseDoc) as {
    ambience: {
      enclosures: { min: number[]; max: number[] }[];
      beds: { min: number[]; max: number[] }[];
    };
  };
  withOverlappingBed.ambience.beds[0]!.min = [...withOverlappingBed.ambience.enclosures[0]!.min];
  withOverlappingBed.ambience.beds[0]!.max = [...withOverlappingBed.ambience.enclosures[0]!.max];
  assert.throws(
    () => readWorldManifest(withOverlappingBed),
    /World manifest:/,
    'rejects bed intersecting enclosure',
  );

  // Game pack emits every referenced preset sound layer + reverb IR as kind: 'sound'.
  const manifestBytes = new TextEncoder().encode(manifestJson);
  const worldMetaPath = 'assets/world.thornhold/thornhold.world.json';
  const catalog: readonly CatalogAsset[] = [
    {
      id: 'world.thornhold',
      kind: 'world',
      directory: 'assets/world.thornhold',
      files: [
        { path: worldMetaPath, sha256: '0'.repeat(64), byteLength: manifestBytes.byteLength },
      ],
      metadata: {
        size: world.heightfield.size,
        chunkSize: world.heightfield.chunkSize,
        chunkCount: world.heightfield.chunksPerAxis * world.heightfield.chunksPerAxis,
        seaLevel: world.heightfield.seaLevel,
        settlementCount: world.settlements.length,
        roadCount: world.roads.length,
        riverCount: world.rivers.length,
        scatterCount: world.scatters.length,
      },
    },
  ];
  const artifacts: readonly Artifact[] = [{ path: worldMetaPath, bytes: manifestBytes }];
  const packFiles = await compileGamePack(
    {
      name: 'ambience_pack',
      format: 'game_assets',
      directory: 'packs/ambience',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      audio: 'wav',
      archive: false,
      assets: [{ id: 'thornhold', source: 'world.thornhold', path: 'thornhold' }],
    },
    catalog,
    artifacts,
    undefined,
    { stdLibrary: STD_FILES },
  );
  const gameManifestFile = packFiles.find(
    (f) => f.path.endsWith('/assets.json') || f.path === 'assets.json',
  );
  assert.ok(gameManifestFile, 'assets.json emitted');
  const gameManifest = readGameAssetManifest(
    JSON.parse(new TextDecoder().decode(gameManifestFile.bytes)),
  );
  const soundIds = new Set(gameManifest.assets.filter((a) => a.kind === 'sound').map((a) => a.id));
  for (const preset of Object.values(amb.presets)) {
    for (const layer of preset!.layers) {
      assert.ok(soundIds.has(layer.sound), `game pack emits preset sound ${layer.sound}`);
    }
  }
  for (const reverbId of Object.values(amb.reverb ?? {})) {
    assert.ok(soundIds.has(reverbId!), `game pack emits reverb IR ${reverbId}`);
  }
};

testAmbienceModuleAndSounds();
testMixerVectorsAndTiers();
const pending = testWorldManifestAndPack().then(() => {
  console.log('worldambience tests ok');
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (bucket) bucket.push(pending);
else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
