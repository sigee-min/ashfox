import { dressingSource } from './fixtures';
import { ambientSpec, INDEX_SOURCE, INDEX_PATH } from './defaults';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  effectRules,
  type WorldAmbientPresetMap,
} from '../../../../packages/library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';

import { pickWorldAmbientPresets } from '../../src/compiler/world/village/ambient';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';

export const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const STD_AMBIENT_PATH = virtualLibraryLogicalPath(ambientSpec);
export const STD_AMBIENT_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'packages', STD_AMBIENT_PATH),
  'utf8',
);
const STD_AMBIENT = resolveWorldAmbient('worldparticles.ashfox', (p) =>
  p === INDEX_PATH
    ? INDEX_SOURCE
    : (dressingSource(p) ?? (p === STD_AMBIENT_PATH ? STD_AMBIENT_SOURCE : undefined)),
).ambient;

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

/** Disposes a headless Three.js WebGLRenderer even when globalThis.self lacks cancelAnimationFrame. */
export const disposeWebGLRenderer = (renderer: THREE.WebGLRenderer): void => {
  const selfCtx = (globalThis as { self?: { cancelAnimationFrame?: (id: number) => void } }).self;
  const patch = selfCtx !== undefined && typeof selfCtx.cancelAnimationFrame !== 'function';
  if (patch) selfCtx.cancelAnimationFrame = () => {};
  try {
    renderer.dispose();
  } finally {
    if (patch) delete selfCtx.cancelAnimationFrame;
  }
};
