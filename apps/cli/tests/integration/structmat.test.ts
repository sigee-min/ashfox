import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  buildStructureGlbBytes,
  compileDirectoryWorkspace,
  virtualLibrarySpecifierFromPath,
  type CompiledModel,
} from '@ashfox/engine-core';
import { buildStructureScene } from '@ashfox/render-core';
import {
  isThreeInstancedMesh,
  isThreeMesh,
  isThreeSkinnedMesh,
  isThreeStandardMaterial,
} from '../../../../packages/render-core/src/threeGuards';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const loadStdLibs = (dir: string, rel: string, out: Map<string, string>): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) loadStdLibs(path.join(dir, e.name), next, out);
    else if (e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(path.join(dir, e.name), 'utf8'));
    }
  }
  return out;
};

const runChecks = async (): Promise<void> => {
  const showcase = path.join(REPO_ROOT, 'showcase');
  const compiled = compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'structmat',
      packages: [
        {
          name: 'structures',
          root: 'assets/structures',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'tavern', path: 'tavern.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
        {
          name: 'models',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'wall_lantern', path: 'wall_lantern.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    ['assets/structures/tavern.ashfox', 'assets/models/wall_lantern.ashfox'].map((p) => ({
      path: p,
      source: fs.readFileSync(path.join(showcase, p), 'utf8'),
    })),
    loadStdLibs(path.join(REPO_ROOT, 'library/std'), '', new Map()),
  );
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const prod = compiled.ok ? compiled.products.find((p) => p.kind === 'structure') : undefined;
  assert.ok(prod?.kind === 'structure');
  const { structure } = prod;
  const glbBytes = buildStructureGlbBytes(structure, { includeLods: false });
  const glbBase64 = Buffer.from(glbBytes).toString('base64');

  const handle = await buildStructureScene(
    {
      id: structure.id,
      size: structure.grid.size,
      glb: glbBase64,
      playableMeta: structure.playableMeta,
      floors: structure.grid.floors,
      rooms: structure.grid.rooms,
    },
    { dioramaBase: false },
  );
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

    const twilightHandle = await buildStructureScene(
      {
        id: structure.id,
        size: structure.grid.size,
        glb: glbBase64,
        playableMeta: structure.playableMeta,
        floors: structure.grid.floors,
        rooms: structure.grid.rooms,
      },
      { dioramaBase: false, twilight: true },
    );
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
  const customHandle = await buildStructureScene(
    {
      id: structure.id,
      size: structure.grid.size,
      glb: Buffer.from(customGlb).toString('base64'),
      playableMeta: structure.playableMeta,
      floors: structure.grid.floors,
      rooms: structure.grid.rooms,
    },
    { dioramaBase: false },
  );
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
  const lodHandle = await buildStructureScene(
    {
      id: structure.id,
      size: structure.grid.size,
      glb: Buffer.from(lodGlbBytes).toString('base64'),
      playableMeta: structure.playableMeta,
      floors: structure.grid.floors,
      rooms: structure.grid.rooms,
    },
    { dioramaBase: false },
  );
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

  console.log('render-core structure GLB layer materials and custom InstancedMesh props ok');
};
void runChecks();
