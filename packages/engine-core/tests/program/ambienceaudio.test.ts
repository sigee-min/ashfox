import { testThemes } from '../support/look';
import { ambienceSpec, INDEX_SOURCE, STD_INDEX } from '../support/defaults';
import { collectSettlementBeds } from '../../src/compiler/world/village/ambientBeds';

import { indexEnclosures } from '../../src/compiler/world/village/enclosureIndex';
import { AMBIENT_STAGE_BITS } from '../../../../packages/library/sdk/spec/ambient';
import type { WorldAmbienceBed } from '../../../../packages/library/sdk/spec/ambience';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateSoundQuality,
  formatSoundGateFailure,
  renderSpaceImpulseResponse,
} from '@ashfox/audio-core';
import {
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
} from '../../../../packages/library/sdk/spec/ambience';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  ambienceReverbAssetId,
  compileAmbienceSoundAssets,
} from '../../src/compiler/world/ambienceAssets';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';
import { extractSourceImports, virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { SourceInputError } from '../../src/project/source/failure';
import { parseWorldSource, worldSourceImports } from '../../src/project/world';
import { STD_LOOK_LIBRARY } from '../support/look';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_FILES = new Map<string, string>(
  [...STD_LOOK_LIBRARY.entries()].map(([spec, src]) => [virtualLibraryLogicalPath(spec), src]),
);
const readStd = (logicalPath: string): string | undefined => STD_FILES.get(logicalPath);
const sourceFiles = new Map([...STD_FILES].map(([path, source]) => [path, { path, source }]));

const assertNear = (actual: number, expected: number, tol: number, label: string): void => {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} (+/-${tol}), got ${actual}`,
  );
};

// std/core/ambience/presets resolves all 22 seed presets + all 5 attach rule groups.
const testAmbienceModuleAndSounds = (): void => {
  assert.ok(extractSourceImports(INDEX_SOURCE).includes(ambienceSpec));
  const probe = 'ashfox 1\nworld p { terrain { size = 64u; chunk_size = 64u; seed = 1; } }';
  assert.ok(extractSourceImports(probe).includes(STD_INDEX));
  assert.ok(
    worldSourceImports(parseWorldSource(probe, 'p.ashfox')).some((i) => i.path === STD_INDEX),
  );

  const { ambience, modulePath } = resolveWorldAmbience('p.ashfox', readStd);
  assert.equal(modulePath, virtualLibraryLogicalPath(ambienceSpec));
  assert.equal(Object.keys(ambience.presets).length, 22);
  for (const id of Object.keys(ambience.presets)) {
    const preset = ambience.presets[id];
    assert.ok(preset && preset.layers.length > 0, `seed preset ${id}`);
  }
  assert.ok(Object.keys(ambience.propRules).length >= 2, 'PropRules present');
  assert.ok(Object.keys(ambience.structureSpaceRules).length === 3, 'StructureRules spaces');
  assert.ok(ambience.layout.buildings.length >= 3, 'StructureRules roles');
  assert.ok(Object.keys(ambience.biomeRules).length >= 8, 'AreaRules biomes');
  assert.deepEqual(
    ambience.biomeRules.tropical_rainforest?.map(({ preset }) => preset),
    ['forest_birds', 'wind_open'],
  );
  assert.deepEqual(
    ambience.biomeRules.desert_sand?.map(({ preset }) => preset),
    ['wind_open'],
  );
  assert.ok(Object.keys(ambience.waterRules).length >= 4, 'WaterRules present');
  assert.ok(Object.keys(ambience.weatherRules).length >= 2, 'WeatherRules present');

  const allPresets: Record<AmbiencePresetId, WorldAmbiencePresetWire> = {};
  for (const id of Object.keys(ambience.presets)) {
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
  assert.throws(
    () => compileAmbienceSoundAssets(fullWire, ambience, new Map()),
    (error: unknown) => {
      assert.ok(error instanceof SourceInputError);
      assert.equal(error.detail.code, 'sound.missing');
      assert.match(error.detail.file, /^assets\/sounds\/ambience_/u);
      assert.equal(error.detail.span?.start.line, 3);
      return true;
    },
  );
  const compiled = compileAmbienceSoundAssets(fullWire, ambience, sourceFiles);
  const compiledAgain = compileAmbienceSoundAssets(fullWire, ambience, sourceFiles);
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
  for (const id of Object.keys(ambience.presets)) {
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

// Golden mixer math vectors + LOOK_QUALITY_TIERS.ambientVoicesMax.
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
    fs.readFileSync(
      path.join(REPO_ROOT, 'packages/library/sdk/spec/ambience.vectors.json'),
      'utf8',
    ),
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

testAmbienceModuleAndSounds();
testMixerVectorsAndTiers();

for (const regime of ['medieval_town', 'modern_urban'] as const) {
  const { ambience } = resolveWorldAmbience('beds.ashfox', (path) => {
    const src = readStd(path);
    if (path !== virtualLibraryLogicalPath(ambienceSpec)) return src;
    return src
      ?.replace(
        'area_plaza: string = "plaza_crowd:day,dusk"',
        'area_plaza: string = "plaza_crowd:day|plaza_crowd:day"',
      )
      .replace(
        new RegExp(`\\[${regime}\\]; }; }; preset = \\w+; stages = \\[[^\\]]+\\];`, 'g'),
        (() => {
          let mask = 'night';
          return () => {
            const result = '[' + regime + ']; }; }; preset = PlazaCrowd; stages = [' + mask + '];';
            mask = 'dusk';
            return result;
          };
        })(),
      );
  });
  const beds: WorldAmbienceBed[] = [];
  collectSettlementBeds(
    [
      {
        name: 'square',
        at: [0, 0],
        theme: testThemes[regime],
        radius: 40,
        safeZone: 2,
        padElevation: 5,
        placements: [],
        village: {
          plan: 'plaza_ring',
          center: 'well',
          dressing: 'low',
          plazaCenter: [0, 0],
          plazaRadius: 8,
          plazaElevation: 5,
          lanes: [],
          plinths: [],
          exclusionMasks: [],
          props: [
            {
              id: 'well',
              kind: 'well',
              asset: 'well',
              position: [0, 5, 0],
              scale: 1,
              facingDeg: 0,
            },
          ],
        },
      },
    ],
    ambience,
    indexEnclosures([]),
    beds,
  );
  const r = regime === 'modern_urban' ? 30 : 18;
  const { day, dusk, night } = AMBIENT_STAGE_BITS;
  assert.deepEqual(
    beds.map(({ region, stageMask, min, max, preset }) => [region, stageMask, min, max, preset]),
    [
      ['plaza:square', day, [-14, 5, -14], [14, 15, 14], 'plaza_crowd'],
      ['settlement:square', night | dusk, [-r, 5, -r], [r, 15, r], 'plaza_crowd'],
    ],
  );
}

console.log('ambienceaudio tests ok');
