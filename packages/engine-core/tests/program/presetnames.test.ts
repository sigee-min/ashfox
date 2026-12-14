import { cameraSpec, lookSpec, INDEX_SOURCE, INDEX_PATH } from '../support/defaults';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CAMERA_PRESET_IDS,
  type CameraPresetId,
} from '../../../../packages/library/sdk/spec/camera';
import { LOOK_PRESET_IDS, type LookPresetId } from '../../../../packages/library/sdk/spec/look';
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

for (const id of [...CAMERA_PRESET_IDS, ...LOOK_PRESET_IDS]) {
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
for (const preset of CAMERA_PRESET_IDS) {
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
for (const preset of LOOK_PRESET_IDS) {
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
