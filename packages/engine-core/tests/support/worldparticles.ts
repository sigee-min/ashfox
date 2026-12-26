import { ambientSpec, INDEX_SOURCE, INDEX_PATH } from './defaults';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  effectRules,
  type WorldAmbientPresetMap,
  type WorldAmbientEmitter,
} from '../../../../packages/library/sdk/spec/ambient';
import {
  pickWorldAmbientPresets,
  resolveAmbientEffects,
} from '../../src/compiler/world/ambientEffects';
import { loadStdLibsCached } from './stdlibs';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const STD_AMBIENT_PATH = virtualLibraryLogicalPath(ambientSpec);
export const STD_AMBIENT_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'packages', STD_AMBIENT_PATH),
  'utf8',
);
const FIXTURES = 'std/world/dressing/fixtures';
const sources = new Map([
  [INDEX_PATH, INDEX_SOURCE],
  [STD_AMBIENT_PATH, STD_AMBIENT_SOURCE],
  [virtualLibraryLogicalPath(FIXTURES), loadStdLibsCached().get(FIXTURES)!],
]);
const STD_AMBIENT = resolveAmbientEffects('worldparticles.ashfox', (p) => sources.get(p)).ambient;

export const ALL_STD_PRESETS: WorldAmbientPresetMap = pickWorldAmbientPresets(
  STD_AMBIENT,
  (Object.keys(effectRules) as (keyof typeof effectRules)[]).map((preset): WorldAmbientEmitter =>
    preset === 'chimney_smoke'
      ? {
          preset,
          shape: 'point',
          position: [0, 0, 0],
          rateScale: 1,
          seed: `seed_${preset}`,
          radius: 0.4,
          stageMask: 15,
        }
      : {
          preset,
          shape: 'point',
          position: [0, 0, 0],
          rateScale: 1,
          seed: `seed_${preset}`,
          stageMask: 15,
        },
  ),
);

export const cameraLookingAt = (
  pos: readonly [number, number, number],
  target: readonly [number, number, number],
  fov = 60,
): THREE.PerspectiveCamera => {
  const cam = new THREE.PerspectiveCamera(fov, 16 / 9, 0.25, 400);
  cam.position.set(pos[0], pos[1], pos[2]);
  cam.lookAt(target[0], target[1], target[2]);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
};
