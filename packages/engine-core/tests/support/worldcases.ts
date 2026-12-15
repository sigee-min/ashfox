import { ALL_STD_PRESETS } from './worldparticles';
import type { ManifestCase } from './gamecases';

type Doc = Record<string, unknown>;

const baseWorld = {
  schemaVersion: 1,
  id: 'ambience_wire',
  size: 64,
  chunkSize: 32,
  chunksPerAxis: 2,
  seaLevel: 0,
  heightMin: -2,
  heightMax: 20,
  heightBin: {
    layout: 'column_top_u16',
    samplesPerAxis: 2,
    spacing: 32,
    decodeMin: -2,
    decodeMax: 20,
  },
  chunks: [
    { cx: 0, cz: 0 },
    { cx: 1, cz: 1 },
  ],
};
const withField = (key: string, value: unknown): Doc => ({ ...baseWorld, [key]: value });
const withState = (state: Doc): Doc => withField('worldState', state);

const layer = {
  sound: 'ambience/nature/river_current',
  gain: 0.5,
  innerRadius: 4,
  outerRadius: 25,
  stageMask: 15,
  rainCoupling: 0,
  windCoupling: 0,
};
const emitter = {
  preset: 'river_flow',
  shape: 'polyline',
  points: [
    [1, 0, 0],
    [2, 0, 0],
  ],
  gainScale: 1,
  stageMask: 15,
  enclosure: -1,
  seed: 'river',
};
const enclosure = {
  id: 'room',
  min: [10, 0, 10],
  max: [12, 2, 12],
  space: 'stone_hall',
  openness: 0.5,
  adjacent: [],
};
const bed = {
  preset: 'river_flow',
  region: 'shore',
  min: [0, 0, 0],
  max: [9, 2, 9],
  clipPlanes: [[1, 0, 1, 9]],
  gainScale: 1,
  stageMask: 1,
  seed: 'shore',
};
const base = {
  emitters: [emitter],
  enclosures: [enclosure],
  beds: [],
  presets: { river_flow: { layers: [layer] } },
};
export const ambienceFixture = { base, bed, enclosure };
const asCase = (label: string, doc: Doc, diagnostic?: RegExp): ManifestCase => ({
  label,
  json: JSON.stringify(doc),
  ...(diagnostic ? { diagnostic } : {}),
});
const withAmbience = (patch: Doc): Doc => withField('ambience', { ...base, ...patch });
const chimney = {
  residentModels: [],
  ambientPresets: { chimney_smoke: ALL_STD_PRESETS.chimney_smoke },
  ambientEmitters: [
    {
      preset: 'chimney_smoke',
      shape: 'point',
      position: [1, 2, 3],
      radius: 0.4,
      rateScale: 1,
      stageMask: 15,
      seed: 'inn',
    },
  ],
};
const legacyField = ['sound', 'Zones'].join('');
const mist = { ...ALL_STD_PRESETS.snow, initSpeedY: -2, spreadSpeed: 0.1, requiresRadius: false };
const mistWorld = (response: Doc, effect: Doc = mist) =>
  withState({
    weatherPresets: [
      {
        preset: 'drizzle',
        precipKind: 'rain',
        precipPreset: 'mist',
        precipIntensity: 0.5,
        response,
      },
    ],
    life: { ambientEmitters: [], residentModels: [], ambientPresets: { mist: effect } },
  });
const response = { wetness: 0.8, cloud: 0.7, impact: 'mist' };
export const ambienceManifestCases: readonly ManifestCase[] = [
  asCase('workspace weather effect', mistWorld(response)),
  asCase('no impact', mistWorld({ ...response, impact: null })),
  asCase(
    'missing custom velocity',
    mistWorld(response, { ...mist, initSpeedY: undefined }),
    /ambientPresets/,
  ),
  asCase('bad cloud', mistWorld({ ...response, cloud: -1 }), /response/),
  asCase('bad wetness', mistWorld({ ...response, wetness: 1.1 }), /response/),
  asCase('missing impact binding', mistWorld({ ...response, impact: 'absent' }), /response/),
  asCase('bad impact', mistWorld({ ...response, impact: 1 }), /response/),
  asCase('wrong world version', withField('schemaVersion', 2), /schemaVersion/),
  asCase('valid world without ambience', baseWorld),
  asCase(
    'valid shoreline and enclosure',
    withAmbience({ beds: [bed], reverb: { stone_hall: 'ambience/reverb/stone_hall' } }),
  ),
  asCase(
    'declared workspace preset',
    withAmbience({
      emitters: [{ ...emitter, preset: 'inlet' }],
      presets: { inlet: { layers: [layer] } },
    }),
  ),
  asCase('empty ambience', withField('ambience', {}), /ambience.*missing required field/),
  asCase('dangling preset', withAmbience({ presets: {} }), /missing used preset/),
  asCase(
    'unknown preset',
    withAmbience({ presets: { ...base.presets, invented: { layers: [layer] } } }),
    /ambience.presets.*unknown field/,
  ),
  asCase(
    'workspace resident model',
    withState({
      life: {
        ambientEmitters: [],
        residentModels: ['miner'],
        residents: [{ model: 'miner', carry: 'none', speedMps: 1.25 }],
      },
    }),
  ),
  asCase(
    'legacy resident list',
    withState({ life: { ambientEmitters: [], archetypes: [] } }),
    /worldState.life/,
  ),
  asCase('chimney smoke', withState({ life: chimney })),
  asCase(
    'extra smoke field',
    withState({ life: { ...chimney, smoke: [] } }),
    /worldState.life.*unknown field/,
  ),
  asCase(
    'retired life field',
    withState({ life: { ambientEmitters: [], residentModels: [], [legacyField]: [] } }),
    /worldState.life.*unknown field/,
  ),
  asCase(
    'mixed shape',
    withAmbience({ emitters: [{ ...emitter, position: [0, 0, 0] }] }),
    /polyline shape/,
  ),
  asCase(
    'bad polyline',
    withAmbience({
      emitters: [
        {
          ...emitter,
          points: [
            [0, 0, 0],
            [0, '0', 0],
          ],
        },
      ],
    }),
    /points.*finite vec3/,
  ),
  asCase(
    'invalid room index',
    withAmbience({ emitters: [{ ...emitter, enclosure: 0.5 }] }),
    /enclosure.*valid enclosure index/,
  ),
  asCase(
    'invalid bed clip plane',
    withAmbience({ beds: [{ ...bed, clipPlanes: [[0, 0, 0, 1]] }] }),
    /clipPlanes.*nonzero normals/,
  ),
  asCase(
    'room overlap',
    withAmbience({ beds: [{ ...bed, min: enclosure.min, max: enclosure.max, clipPlanes: [] }] }),
    /overlaps indoor/,
  ),
  asCase(
    'asymmetric room',
    withAmbience({
      enclosures: [
        { ...enclosure, adjacent: [1] },
        { ...enclosure, id: 'other' },
      ],
    }),
    /adjacent.*asymmetr/,
  ),
  asCase(
    'invalid interval',
    withAmbience({ presets: { river_flow: { layers: [{ ...layer, intervalS: [2, 1] }] } } }),
    /intervalS/,
  ),
  asCase(
    'invalid reverb space',
    withAmbience({ reverb: { outdoor: 'ambience/reverb/outdoor' } }),
    /ambience.reverb.*unknown field/,
  ),
];
