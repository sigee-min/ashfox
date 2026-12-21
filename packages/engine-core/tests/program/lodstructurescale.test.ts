import assert from 'node:assert/strict';
import * as THREE from 'three';
import { lodErrorFromReferenceDistance } from '../../../../packages/library/sdk/spec/look';
import { selectLodTierByProjectedError } from '../../../../packages/library/sdk/three/core/lodTransition';
import { registerTest } from '../support/pending';
import { assertShowcaseStructureLods } from '../support/structurelod';

registerTest(
  assertShowcaseStructureLods(true).then(() => {
    const errors = [0, lodErrorFromReferenceDistance(28, 1), lodErrorFromReferenceDistance(75, 2)];
    const box = { boundsMin: [-4, 0, -4] as const, boundsMax: [4, 8, 4] as const };
    const c = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 500);
    for (const [z, cur, q, exp] of [
      [49, 0, 'balanced', 1],
      [49, 1, 'high', 0],
      [124, 1, 'balanced', 2],
      [124, 2, 'high', 1],
      [124, 2, 'ultra', 1],
    ] as const) {
      c.position.set(0, 4, z);
      c.lookAt(0, 4, 0);
      c.updateMatrixWorld(true);
      assert.equal(selectLodTierByProjectedError(errors, c, box, null, cur, { quality: q }), exp);
    }
  }),
);
