import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { compileModelGlbBytes, openAssetProject } from '@ashfox/engine-core';
import { loadModelGlbScene, type ModelGlbMetaOptions } from '@ashfox/render-core';
import { bipedSource } from '../../../../packages/engine-core/tests/support/actors';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import { loadStdLibsCached } from '../../../../packages/engine-core/tests/support/stdlibs';
import {
  AshfoxEquipError,
  collectAnchors,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { mergeEquipmentSpecs, resolveRenderEquipment } from '../../src/observe/equipment';
import { sealObservation } from '../../src/observe/prepare';
import { readInput } from '../../src/observe/read';
import { makeArmorPieceSrc } from './support/armorfixture';
import { commandOutput, pkgSpec, withTempDir, worker } from './support/observecheck';

const BIPED_HOST_SRC = bipedSource(
  'BipedSkeleton',
  'guard_host',
  `  motion walk : biped.BipedRig { duration = 1.0s; fps = 24; loop = loop; rest_relative = true; track chest.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 45deg, 0deg) smooth; key 1s = (0deg, 0deg, 0deg) smooth; } track head.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 30deg, 0deg) smooth; key 1s = (0deg, 0deg, 0deg) smooth; } }
  motions = [walk];`,
);

const compileModelFixture = async (entryName: string, source: string) => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'armor_equip_test',
    packages: [pkgSpec({ name: 'models', root: 'assets/models', entries: [entryName] })],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist' },
    exports: [],
  });
  const compiled = compileDirectoryWorkspace(
    cfg,
    [{ path: `assets/models/${entryName}.ashfox`, source }],
    loadStdLibsCached(),
  );
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const prod = compiled.products[0]!;
  assert.equal(prod.kind, 'model');
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: {
      id: entryName,
      revision: 'r1',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
  assert.ok(opened.ok);
  const glbMeta: ModelGlbMetaOptions = {
    hooks: prod.hooks,
    rigContract: prod.telemetry?.rigContract,
    rigSockets: prod.telemetry?.rigSockets,
  };
  const glbBytes = await compileModelGlbBytes(opened.project.document, {
    includeLods: false,
    ...glbMeta,
  });
  return { document: opened.project.document, glbMeta, glbBytes };
};

const assertWorldAligned = (a: THREE.Object3D, b: THREE.Object3D, label: string): void => {
  a.updateMatrixWorld(true);
  b.updateMatrixWorld(true);
  assert.ok(
    a.getWorldPosition(new THREE.Vector3()).distanceTo(b.getWorldPosition(new THREE.Vector3())) <
      1e-4,
    label,
  );
  assert.ok(
    Math.abs(
      a
        .getWorldQuaternion(new THREE.Quaternion())
        .dot(b.getWorldQuaternion(new THREE.Quaternion())),
    ) > 0.9999,
    label,
  );
};

void withTempDir('ashfox-equip-cli-', async (tmp) => {
  const biped = await compileModelFixture('guard_host', BIPED_HOST_SRC);
  const helm = await compileModelFixture(
    'plate_helm',
    makeArmorPieceSrc('plate_helm', 'BipedRig', 'armor_head'),
  );
  const cuirass = await compileModelFixture(
    'plate_cuirass',
    makeArmorPieceSrc('plate_cuirass', 'BipedRig', 'armor_chest'),
  );

  // 1. Armor mounting (GLB + ProjectDocument) & bone-following across poseAt.
  const bipedHandle = await loadModelGlbScene(biped.document, {
    glbMeta: biped.glbMeta,
    equipment: {
      armor_head: { kind: 'glb', bytes: helm.glbBytes },
      armor_chest: {
        kind: 'document',
        document: cuirass.document,
        glbMeta: cuirass.glbMeta,
      },
    },
  });
  try {
    const anchors = collectAnchors(bipedHandle.gltfRoot);
    const helmMount = collectAnchors(anchors.armor_head!.children[0]!).mount!;
    const chestMount = collectAnchors(anchors.armor_chest!.children[0]!).mount!;
    assertWorldAligned(helmMount, anchors.armor_head!, 'biped helm rest');
    assertWorldAligned(chestMount, anchors.armor_chest!, 'biped chest rest');
    bipedHandle.poseAt('walk', 0.5);
    assertWorldAligned(helmMount, anchors.armor_head!, 'biped helm walk');
    assert.ok(Math.abs(helmMount.getWorldQuaternion(new THREE.Quaternion()).y) > 0.2);
  } finally {
    bipedHandle.dispose();
  }

  // 2. Fail-closed slot mismatch & unknown socket rejections.
  for (const [slot, code] of [
    ['armor_chest', 'equip.slot-mismatch'],
    ['armor_saddle', 'equip.unknown-socket'],
  ] as const) {
    await assert.rejects(
      () =>
        loadModelGlbScene(biped.document, {
          glbMeta: biped.glbMeta,
          equipment: { [slot]: { kind: 'glb', bytes: helm.glbBytes } },
        }),
      (e: unknown) => e instanceof AshfoxEquipError && e.code === code,
    );
  }

  // 3. Memory source reachability, dotted path resolution, prototype-safe slot keys & CLI --equip validation.
  const dotted = readInput({
    source: BIPED_HOST_SRC,
    name: 'guard_host.ashfox',
    files: {
      './gear/plate_helm.ashfox': makeArmorPieceSrc('plate_helm', 'BipedRig', 'armor_head'),
    },
    equipment: { armor_head: 'gear/./plate_helm.ashfox' },
  });
  sealObservation(dotted);
  assert.equal(
    (await resolveRenderEquipment(dotted, worker, new AbortController().signal))?.armor_head?.kind,
    'glb',
  );

  for (const slot of ['__proto__', 'constructor', 'main_hand']) {
    const bindings = JSON.parse(JSON.stringify({ [slot]: 'missing.glb' }));
    assert.deepEqual(Object.entries(mergeEquipmentSpecs(undefined, bindings)!), [
      [slot, 'missing.glb'],
    ]);
    assert.throws(() => mergeEquipmentSpecs(bindings, bindings), {
      code: 'observe.arguments',
    });
  }
  const hostPath = path.join(tmp, 'guard.ashfox');
  fs.writeFileSync(hostPath, BIPED_HOST_SRC);
  for (const args of [
    ['render', hostPath, '--equip', 'noequals'],
    ['render', hostPath, '--equip', '__proto__=missing.glb'],
    ['render', hostPath, '--equip', 'armor_head=a.glb', '--equip', 'armor_head=b.glb'],
  ]) {
    assert.equal((await commandOutput(args)).status, 2, args.join(' '));
  }
  console.log('armorequip: GLB roundtrip, bone-following, prototype-safe slots & CLI checks ok');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
