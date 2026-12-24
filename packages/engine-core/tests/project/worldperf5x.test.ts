import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { createAshfoxWorldAtmosphere } from '../../../../packages/library/sdk/three/adapters/v185';

// 1. Quality tier shadow/cascade contracts.
for (const [tier, cascades, mapSize, maxFar, filter] of [
  ['mobile', 1, 1024, 96, 'pcf'],
  ['balanced', 2, 1024, 145, 'pcss'],
  ['high', 3, 2048, 180, 'pcss'],
  ['ultra', 4, 2048, 220, 'pcss'],
] as const) {
  assert.deepEqual(
    [
      LOOK_QUALITY_TIERS[tier].csmCascades,
      LOOK_QUALITY_TIERS[tier].csmMapSize,
      LOOK_QUALITY_TIERS[tier].csmMaxFar,
      LOOK_QUALITY_TIERS[tier].shadowFilter,
    ],
    [cascades, mapSize, maxFar, filter],
  );
}

// 2. Declarative role shadow casting.
{
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const mkMesh = (name: string, extras: Record<string, unknown>) =>
    Object.assign(
      new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial()),
      {
        name,
        userData: extras,
      },
    );
  const shell = mkMesh('wall', { ashfoxRole: 'structure_shell' });
  const interior = mkMesh('mug', { ashfoxRole: 'interior_props' });
  const off = mkMesh('off', { ashfoxCastShadow: false, ashfoxRole: 'structure_shell' });
  root.add(shell, interior, off);
  scene.add(root);
  const atmo = createAshfoxWorldAtmosphere(scene, undefined);
  atmo.attach(root, new THREE.PerspectiveCamera(46, 1, 0.25, 500));
  atmo.setEnabled(true);
  assert.equal(shell.castShadow, true);
  assert.equal(interior.castShadow, false);
  assert.equal(off.castShadow, false);
  atmo.dispose();
  [shell, interior, off].forEach((m) => {
    m.geometry.dispose();
    (m.material as THREE.Material).dispose();
  });
}
