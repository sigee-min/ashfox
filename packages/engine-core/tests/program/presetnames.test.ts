import { planDirectoryWorld } from '../../src/compiler/directory/world';
import { unmatchedAmbienceRules } from '../../src/compiler/world/ambientDesign';
import {
  cameraSpec,
  lookSpec,
  waterSpec,
  INDEX_SOURCE,
  INDEX_PATH,
  lookPresets,
  cameraPresets,
} from '../support/defaults';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { STD_LOOK_LIBRARY } from '../support/look';
import { SourceFailureError } from '../../src/project/source/failure';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type CameraPresetId } from '../../../../packages/library/sdk/spec/camera';
import { type LookPresetId } from '../../../../packages/library/sdk/spec/look';
import { createCameraResolver } from '../../src/compiler/camera/resolve';
import { resolveLook } from '../../src/compiler/look/resolve';
import { presetDesignName } from '../../src/compiler/presetDesignName';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';

const names: Record<CameraPresetId | LookPresetId, string> = {
  natural_eye: 'NaturalEye',
  cinematic_vista: 'CinematicVista',
  street_level: 'StreetLevel',
  portrait_subject: 'PortraitSubject',
  product_studio: 'ProductStudio',
  fixed_exposure: 'FixedExposure',
  sunlit_voxel: 'SunlitVoxel',
  golden_hour: 'GoldenHour',
  modern_daylight: 'ModernDaylight',
  moonlit_lantern: 'MoonlitLantern',
  overcast_moody: 'OvercastMoody',
};

for (const id of [...cameraPresets, ...lookPresets]) {
  assert.equal(presetDesignName(id), names[id], id);
}

for (const [id, expected] of [
  ['', ''],
  ['___', ''],
  ['a__b', 'AB'],
  ['_golden_hour_', 'GoldenHour'],
] as const) {
  assert.equal(presetDesignName(id), expected, id);
}

const readModule = (moduleId: string) =>
  readFileSync(
    resolve(__dirname, '../../../..', 'packages', virtualLibraryLogicalPath(moduleId)),
    'utf8',
  );

const camera = readModule(cameraSpec);
const resolver = createCameraResolver(camera, virtualLibraryLogicalPath(cameraSpec));
for (const preset of cameraPresets) {
  assert.equal(resolver.resolve('model', 0, { preset }).preset, preset);
}
assert.throws(
  () =>
    createCameraResolver(
      camera.replace('natural_eye', 'natural__eye'),
      virtualLibraryLogicalPath(cameraSpec),
    ),
  /Invalid camera view-kind rule/,
);

const look = readModule(lookSpec);
for (const preset of lookPresets) {
  assert.equal(
    resolveLook(preset, 'test.ashfox', (lookup) => (lookup === INDEX_PATH ? INDEX_SOURCE : look))
      .look.preset,
    preset,
  );
}
assert.throws(
  () =>
    resolveLook('golden__hour' as LookPresetId, 'test.ashfox', (lookup) =>
      lookup === INDEX_PATH ? INDEX_SOURCE : look,
    ),
  /look preset/,
);

const entry = 'valley.ashfox';
const world = `ashfox 1
world valley {
  import "./sky.ashfox" as sky;
  import "./optics.ashfox" as optics;
  look {preset = sky.Dusk;}
  camera {preset = optics.FarView;}
  water {preset = optics.Bay;}
  terrain {size = 64u; chunk_size = 64u; seed = 5; hydrology {rivers = 0; lakes = false;}}
  region core {landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate;}
}`;
const record = (spec: string, name: string) =>
  readModule(spec)
    .match(/export design \w+ : \w+ \{[^}]+\}/u)![0]
    .replace(/design \w+/u, 'design ' + name);
const files = new Map(
  Array.from(STD_LOOK_LIBRARY, ([spec, source]) => [
    virtualLibraryLogicalPath(spec),
    { path: virtualLibraryLogicalPath(spec), source },
  ]),
);
const add = (path: string, body: string) =>
  files.set(path, { path, source: 'ashfox 1\nmodule local { ' + body + ' }' });
add('sky.ashfox', record(lookSpec, 'Dusk').replace('#3f78c8', '#102030'));
add(
  'optics.ashfox',
  record(cameraSpec, 'FarView').replace('fov = 46', 'fov = 58') +
    '\n' +
    record(waterSpec, 'Bay').replace('clarity = 0.88', 'clarity = 0.73'),
);
const compile = (source: string) =>
  prepareDirectoryWorld(files.set(entry, { path: entry, source }), entry, []).world;
const product = compile(world);
assert.deepEqual(product.look.sky.zenithRgb, [16, 32, 48]);
assert.equal(product.cameraViews.camera.fov, 58);
assert.ok(
  product.water.length &&
    product.water.every((body) => body.preset === 'bay' && body.clarity === 0.73),
);
for (const id of ['Dusk', 'FarView', 'Bay']) {
  assert.throws(
    () => compile(world.replace(id, id + 's')),
    (err: unknown) => {
      assert.ok(err instanceof SourceFailureError);
      assert.ok(JSON.stringify(err.diagnostics[0]?.suggestions).includes(id));
      return true;
    },
  );
}
assert.throws(() => compile(world.replace('optics.Bay', 'sky.Bay')), /water_preset/);

const soundscape = world.replace(
  '  look {',
  '  import "./sounds.ashfox" as sounds; ambience = sounds.Beds; look {',
);
const rules =
  'import "std/sound/ambient/nature" as local;' +
  'export design DawnChorus : ambience_preset { layers = [{ sound = local.river_current; gain = 0.5; radius = (1,10); stages = [day]; }]; }' +
  'export design Chorus : ambience_rule { when = { biome = { none = [uninhabited]; }; }; preset = DawnChorus; }' +
  'export design Silence : ambience_rule { when = { settlement = { any = [absent]; }; }; preset = DawnChorus; }' +
  'export design Beds : ambience_rules { rules = [Chorus,Silence]; }';
add('sounds.ashfox', rules);
const plan = planDirectoryWorld(files.set(entry, { path: entry, source: soundscape }), entry, []);
for (const file of ['sounds.ashfox', 'optics.ashfox', 'sky.ashfox'])
  assert.ok(plan.paths.has(file), file);
const voiced = plan.build();
assert.ok(voiced.ambience.beds.some((b) => b.preset === 'dawn_chorus'));
const warnings = unmatchedAmbienceRules(plan.ambience, voiced).filter(
  (d) => d.file === 'sounds.ashfox',
);
assert.equal(warnings.length, 1);
assert.equal(warnings[0]?.code, 'ambience.unmatched');
assert.match(warnings[0]!.message, /Beds\.rules\[1\]/u);
add('sounds.ashfox', rules.replace('preset = DawnChorus', 'preset = DawnChoru'));
assert.throws(() => compile(soundscape), /DawnChorus/);
