import * as THREE from 'three';

import type { CompiledVfx } from '@ashfox/engine-core';
import { reviveTransportBytes } from '@ashfox/internal-contracts';
import { captureNodeRests, disposeGlbTree, parseGlbBytes, restoreNodeRests } from './glbLoad';
import {
  applyAshfoxLoop,
  isAshfoxLoopClip,
  prepareAshfoxTemplate,
} from '../../../packages/library/sdk/three/adapters/v185';

export interface VfxObservationPayload {
  readonly look: import('../../../packages/library/sdk/spec/look').ResolvedLook;
  readonly glb: Uint8Array;
  readonly durationSeconds: number;
  readonly loop: CompiledVfx['loop'];
  readonly flipbookManifest: CompiledVfx['flipbookManifest'];
}

export interface VfxGlbHandle {
  readonly root: THREE.Group;
  readonly clips: readonly THREE.AnimationClip[];
  poseAt(timeSeconds: number): void;
  dispose(): void;
}

/**
 * Loads a canonical compiled VFX `.glb` through `GLTFLoader` + `prepareAshfoxTemplate` and drives
 * animation playback with `THREE.AnimationMixer`.
 */
export const loadVfxGlbScene = async (glbBytes: Uint8Array): Promise<VfxGlbHandle> => {
  const gltf = await parseGlbBytes(reviveTransportBytes(glbBytes));
  prepareAshfoxTemplate(gltf.scene);
  const root = new THREE.Group();
  root.name = 'ashfoxVfxGlbRoot';
  root.add(gltf.scene);
  const rests = captureNodeRests(gltf.scene);
  const mixer = new THREE.AnimationMixer(gltf.scene);
  const clip = gltf.animations[0];
  const action = clip ? mixer.clipAction(clip) : null;
  const loop = clip ? isAshfoxLoopClip(clip) : false;
  if (action) applyAshfoxLoop(action, loop);

  const poseAt = (timeSeconds: number): void => {
    mixer.stopAllAction();
    restoreNodeRests(rests);
    if (clip && action) {
      const dur = clip.duration;
      const t =
        loop && dur > 0
          ? ((timeSeconds % dur) + dur) % dur
          : Math.max(0, Math.min(timeSeconds, dur));
      action.reset();
      action.play();
      mixer.setTime(t);
    }
    root.updateMatrixWorld(true);
  };

  poseAt(0);

  return {
    root,
    clips: gltf.animations,
    poseAt,
    dispose: () => {
      mixer.stopAllAction();
      mixer.uncacheRoot(gltf.scene);
      disposeGlbTree(gltf.scene);
    },
  };
};
