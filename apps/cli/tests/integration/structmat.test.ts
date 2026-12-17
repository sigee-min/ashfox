import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { evaluateGlbPerformance, structurePerformanceKind } from '@ashfox/engine-core';
import { REPO_ROOT, runJson, withTempDir } from './support/observecheck';
import { buildStructureGlbBytes, type CompiledModel } from '@ashfox/engine-core';
import { projectStructurePayload } from '../../src/observe/operations';
import { buildStructureScene } from '@ashfox/render-core';
import {
  isThreeInstancedMesh,
  isThreeMesh,
  isThreeSkinnedMesh,
  isThreeStandardMaterial,
} from '../../../../packages/render-core/src/threeGuards';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';

import { sliceShowcaseWorkspaceCached } from '../../../../packages/engine-core/tests/support/showcasecache';

const runChecks = async (): Promise<void> => {
  const compiled = sliceShowcaseWorkspaceCached({ structures: ['hillside_greenhouse'] });
  const prod = compiled.ok ? compiled.products.find((p) => p.kind === 'structure') : undefined;
  assert.ok(prod?.kind === 'structure');
  const { structure } = prod;
  const glbBytes = buildStructureGlbBytes(structure, { includeLods: false });

  const handle = await buildStructureScene(projectStructurePayload(structure, glbBytes), {
    dioramaBase: false,
  });
  try {
    const meshes: THREE.Mesh[] = [];
    handle.root.traverse((obj) => {
      if (isThreeMesh(obj)) meshes.push(obj);
    });
    assert.ok(meshes.length > 0, 'canonical structure GLB yields Three.js meshes');
    const materials = meshes.flatMap((m) =>
      Array.isArray(m.material) ? m.material : [m.material],
    );
    const std = materials.filter(isThreeStandardMaterial);
    assert.ok(std.length > 0, 'canonical GLB preserves MeshStandardMaterial');
    const translucent = materials.filter((m) => m.transparent && Math.abs(m.opacity - 0.45) < 0.02);
    assert.ok(translucent.length > 0, 'translucent structure batch loads from canonical GLB');
    const emissive = std.filter((m) => m.emissive.r + m.emissive.g + m.emissive.b > 0);
    assert.ok(emissive.length > 0, 'emissive material loads from canonical GLB');

    const twilightHandle = await buildStructureScene(projectStructurePayload(structure, glbBytes), {
      dioramaBase: false,
      twilight: true,
    });
    try {
      let boosted = false;
      twilightHandle.root.traverse((obj) => {
        if (!isThreeMesh(obj)) return;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (isThreeStandardMaterial(m) && m.emissiveIntensity === 2.75) {
            boosted = true;
          }
        }
      });
      assert.ok(boosted, 'twilight mode boosts emissive intensity on canonical GLB materials');
    } finally {
      twilightHandle.dispose();
    }
  } finally {
    handle.dispose();
  }

  // Animated custom structure props export to static rigid InstancedMesh geometry in rest pose.
  const doc = exportProject().document;
  const boneId = Object.keys(doc.scene.nodes).find((k) => doc.scene.nodes[k]?.kind === 'bone')!;
  assert.ok(boneId, 'fixture prop has a root bone');
  const animatedModel: CompiledModel = {
    id: doc.id,
    name: doc.name,
    forward: doc.settings.forward,
    textureDensity: 16,
    textureResolution: [
      doc.settings.textureResolution.width,
      doc.settings.textureResolution.height,
    ],
    scene: doc.scene,
    textures: doc.textures,
    animations: {
      sway: {
        id: 'sway',
        name: 'sway',
        durationSeconds: 1,
        fps: 24,
        loop: 'loop',
        triggers: {},
        channels: {
          swayRot: {
            id: 'swayRot',
            targetNodeId: boneId,
            property: 'rotation',
            keys: [
              { id: 'sway_k0', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
              { id: 'sway_k1', timeSeconds: 1, value: [0, 20, 0], interpolation: 'linear' },
            ],
          },
        },
      },
    },
  };
  const customGlb = buildStructureGlbBytes(
    {
      ...structure,
      bakedMesh: {
        ...structure.bakedMesh,
        instances: [
          { assetKey: 'animated_fox', translation: [4, 2, 0], rotation: 0 },
          { assetKey: 'animated_fox', translation: [8, 2, 0], rotation: 90 },
        ],
      },
      customModels: { animated_fox: animatedModel },
    },
    { includeLods: false },
  );
  const customHandle = await buildStructureScene(projectStructurePayload(structure, customGlb), {
    dioramaBase: false,
  });
  let disposedInstances = 0;
  let expectedInstances = 0;
  try {
    const instanced: THREE.InstancedMesh[] = [];
    customHandle.root.traverse((obj) => {
      if (isThreeInstancedMesh(obj)) {
        const origDispose = obj.dispose.bind(obj);
        obj.dispose = () => {
          disposedInstances += 1;
          origDispose();
        };
        instanced.push(obj);
      }
      assert.ok(!isThreeSkinnedMesh(obj), 'custom prop is baked rigid, never SkinnedMesh');
    });
    expectedInstances = instanced.length;
    assert.ok(instanced.length > 0, 'animated custom prop emits InstancedMesh geometry');
    for (const child of instanced) {
      assert.equal(child.count, 2);
      child.geometry.computeBoundingBox();
      const size = child.geometry.boundingBox!.getSize(new THREE.Vector3());
      assert.ok(
        size.x > 0.1 && size.y > 0.1 && size.z > 0.1,
        'rest-pose bounds stay non-degenerate',
      );
    }
  } finally {
    customHandle.dispose();
  }
  assert.equal(
    disposedInstances,
    expectedInstances,
    'disposeGlbTree disposes InstancedMesh buffers',
  );
  // Multi-tier structure GLB defaults to LOD0 visible and hides LOD1/LOD2 until a LOD loop runs.
  const lodGlbBytes = buildStructureGlbBytes(structure, { includeLods: true });
  const lodHandle = await buildStructureScene(projectStructurePayload(structure, lodGlbBytes), {
    dioramaBase: false,
  });
  try {
    const lod0 = lodHandle.root.getObjectByName(`${structure.id}_LOD0`);
    const lod1 = lodHandle.root.getObjectByName(`${structure.id}_LOD1`);
    const lod2 = lodHandle.root.getObjectByName(`${structure.id}_LOD2`);
    assert.ok(lod0 && lod1 && lod2, 'structure GLB with includeLods emits LOD0, LOD1, LOD2');
    assert.equal(lod0.visible, true, 'LOD0 must be visible by default after prepareAshfoxTemplate');
    assert.equal(lod1.visible, false, 'LOD1 must be hidden by default after prepareAshfoxTemplate');
    assert.equal(lod2.visible, false, 'LOD2 must be hidden by default after prepareAshfoxTemplate');
  } finally {
    lodHandle.dispose();
  }

  console.log('render-core structure GLB layer materials, InstancedMesh props & perf parity ok');
};

const verifyPerformanceParity = (): Promise<void> =>
  withTempDir('ashfox-structperf-', async (temp) => {
    assert.equal(structurePerformanceKind('tree'), 'tree');
    assert.equal(structurePerformanceKind(undefined), 'structure');
    const cases = [
      {
        entry: 'assets/structures/tree_probe.ashfox',
        fixtures: [] as readonly string[],
        auditProfile: 'tree' as const,
        kind: 'tree' as const,
        maxLod1Ratio: 0.6,
      },
      {
        entry: 'assets/structures/cliff_archive.ashfox',
        fixtures: ['assets/structures/cliff_archive.ashfox', 'assets/module/quay/quay.ashfox'],
        auditProfile: undefined,
        kind: 'structure' as const,
        maxLod1Ratio: 0.25,
      },
    ];
    for (const c of cases) {
      const dir = path.join(temp, path.basename(c.entry, '.ashfox'));
      for (const rel of c.fixtures) {
        const target = path.join(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(REPO_ROOT, 'docs/showcase', rel), target);
      }
      const entry = path.join(dir, c.entry);
      if (c.kind === 'tree') {
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.writeFileSync(
          entry,
          `ashfox 1
structure tree_probe {
  traits { tags = [tree]; } seed = 318; density = 1; size = (13b, 16b, 13b);
  outputs = [java_structure, glb];
  palette { bark = oak_log; leaves = oak_leaves; }
  limb { from = (6b, 0b, 6b); to = (6b, 9b, 6b); radius = 0.52; end_radius = 0.22; block = bark; }
  limb { from = (6b, 4b, 6b); to = (9b, 8b, 6b); radius = 0.2; end_radius = 0.08; block = bark; }
  canopy { at = (6b, 9b, 6b); radii = (5, 4, 5); block = leaves; density = 88; }
}`,
        );
      }
      const perf = (await runJson('check', '--json', '--no-cache', entry)).result.performance;
      assert.equal(perf.kind, c.kind, c.entry);
      assert.equal(perf.kind, structurePerformanceKind(c.auditProfile), c.entry);
      assert.equal(perf.budget.kind, c.kind, c.entry);
      assert.equal(perf.budget.maxLod1Ratio, c.maxLod1Ratio, c.entry);
      assert.equal(perf.passed, true, c.entry);

      const built = (await runJson('build', '--json', '--no-cache', entry)).result;
      const glbExport = built.exports.find((e: { id: string }) => e.id.endsWith('_glb'));
      assert.ok(glbExport, `${c.entry}: glb export`);
      const glbBytes = new Uint8Array(
        fs.readFileSync(path.join(glbExport.directory, `${glbExport.id}.glb`)),
      );
      assert.deepEqual(evaluateGlbPerformance(glbBytes, c.kind), perf, c.entry);
      const catalog = JSON.parse(fs.readFileSync(built.catalogPath, 'utf8'));
      const delivered = catalog.assets.find(
        (a: { kind: string; metadata?: { performance?: unknown } }) =>
          a.kind === 'structure' && a.metadata?.performance,
      );
      assert.ok(delivered, `${c.entry}: delivered structure performance metadata`);
      assert.deepEqual(delivered.metadata.performance, perf.metrics, c.entry);
    }
  });

void (async () => {
  await runChecks();
  await verifyPerformanceParity();
})();
