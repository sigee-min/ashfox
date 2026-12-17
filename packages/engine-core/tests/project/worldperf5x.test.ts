import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  buildChunkLodGroup,
  createAshfoxRuntime,
  createAshfoxWorldAtmosphere,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { registerTest } from '../support/pending';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const assertTuningAndPostEffects = (): void => {
  assert.equal(LOOK_QUALITY_TIERS.mobile.csmCascades, 1);
  assert.equal(LOOK_QUALITY_TIERS.mobile.csmMapSize, 1024);
  assert.equal(LOOK_QUALITY_TIERS.mobile.csmMaxFar, 96);
  assert.equal(LOOK_QUALITY_TIERS.mobile.shadowFilter, 'pcf');
  assert.equal(LOOK_QUALITY_TIERS.balanced.csmCascades, 2);
  assert.equal(LOOK_QUALITY_TIERS.balanced.csmMapSize, 1024);
  assert.equal(LOOK_QUALITY_TIERS.balanced.csmMaxFar, 145);
  assert.equal(LOOK_QUALITY_TIERS.balanced.shadowFilter, 'pcf');
  assert.equal(LOOK_QUALITY_TIERS.high.csmCascades, 3);
  assert.equal(LOOK_QUALITY_TIERS.high.csmMapSize, 2048);
  assert.equal(LOOK_QUALITY_TIERS.high.csmMaxFar, 180);
  assert.equal(LOOK_QUALITY_TIERS.high.shadowFilter, 'pcss');
  assert.equal(LOOK_QUALITY_TIERS.ultra.csmCascades, 4);
  assert.equal(LOOK_QUALITY_TIERS.ultra.csmMapSize, 2048);
  assert.equal(LOOK_QUALITY_TIERS.ultra.csmMaxFar, 220);
  assert.equal(LOOK_QUALITY_TIERS.ultra.shadowFilter, 'pcss');
};

const assertCsmTexelSnapAndDeclarativeShadow = (): void => {
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  const mkMesh = (name: string, extras: Record<string, unknown>) => {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ name }),
    );
    m.name = name;
    m.userData = extras;
    return m;
  };
  const shell = mkMesh('custom_wall', { ashfoxRole: 'structure_shell' });
  const scatterSolid = mkMesh('tree_trunk', { ashfoxRole: 'scatter_solid' });
  const leafShingle = mkMesh('canopy_shingle', { ashfoxRole: 'leaf_shingle' });
  const interior = mkMesh('prop_mug', { ashfoxRole: 'interior_props' });
  const explicitOff = mkMesh('explicit_off', {
    ashfoxCastShadow: false,
    ashfoxRole: 'structure_shell',
  });
  root.add(shell, scatterSolid, leafShingle, interior, explicitOff);
  scene.add(root);
  const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 500);
  const atmo = createAshfoxWorldAtmosphere(scene, undefined);
  atmo.attach(root, cam);
  atmo.setEnabled(true);
  assert.equal(shell.castShadow, true);
  assert.equal(scatterSolid.castShadow, true);
  assert.equal(leafShingle.castShadow, false);
  assert.equal(interior.castShadow, false);
  assert.equal(explicitOff.castShadow, false);

  const atmoGroup = scene.getObjectByName('ashfoxWorldAtmosphere')!;
  const dirLights = atmoGroup.children.filter(
    (c): c is THREE.DirectionalLight => (c as THREE.DirectionalLight).isDirectionalLight,
  );
  assert.equal(dirLights.length, 2, '2 CSM cascade directional lights');
  const [l0, l1] = dirLights as [THREE.DirectionalLight, THREE.DirectionalLight];
  assert.equal(l0.shadow.mapSize.width, 1024);
  assert.equal(l0.shadow.autoUpdate, true);
  assert.equal(l1.shadow.autoUpdate, false, 'Cascade 1 throttled via shadow.autoUpdate = false');

  // Frame 0: initial position triggers Cascade 1 update
  cam.position.set(0, 10, 0);
  cam.updateMatrixWorld(true);
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, true);
  // Frame 1 (odd frame): updates; Frame 2 (even frame, tiny move <= 0.75m): skipped!
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, true);
  cam.position.x += 0.1;
  cam.updateMatrixWorld(true);
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, false, 'even frame with <=0.75m move skips Cascade 1');
  // Frame 3 (odd) vs Frame 4 (even with >0.75m move)
  atmo.update(cam, 0.016);
  cam.position.x += 1.2;
  cam.updateMatrixWorld(true);
  atmo.update(cam, 0.016);
  assert.equal(l1.shadow.needsUpdate, true, 'camera move >0.75m refreshes Cascade 1');
  atmo.dispose();
  [shell, scatterSolid, leafShingle, interior, explicitOff].forEach((m) => {
    m.geometry.dispose();
    (m.material as THREE.Material).dispose();
  });
};

const assertRadiusStreamingAndInstancing = async (): Promise<void> => {
  const loadedUrls: string[] = [];
  const manifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'perf5x_world',
    size: 512,
    chunkSize: 64,
    chunksPerAxis: 8,
    horizonFile: 'world_horizon.glb',
    chunks: [
      { cx: 3, cz: 3 },
      { cx: 0, cz: 0 },
    ],
    settlements: [
      {
        placements: [
          {
            structure: 'cottage',
            alias: 'cot_a',
            position: [0, 0, 0],
            facingDeg: 0,
          },
          {
            structure: 'cottage',
            alias: 'cot_b',
            position: [12, 0, 8],
            facingDeg: 90,
          },
          {
            structure: 'cottage',
            alias: 'cot_c',
            position: [-10, 0, 10],
            facingDeg: 180,
          },
        ],
      },
    ],
  };
  const worldScene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene: worldScene,
    fetchFn: async (url) =>
      String(url).endsWith('perf5x.world.json')
        ? new Response(JSON.stringify(manifest), { status: 200 })
        : new Response(null, { status: 404 }),
    loader: {
      loadAsync: async (url: string) => {
        loadedUrls.push(url);
        const g = new THREE.Group();
        if (url.includes('world_horizon.glb')) {
          const pos = new Float32Array([
            -60, 0, -60, -4, 0, -60, -4, 0, -4, -60, 0, -4, -250, 0, -250, -196, 0, -250, -196, 0,
            -196, -250, 0, -196,
          ]);
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
          geo.setIndex([0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6]);
          g.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial()));
          return { scene: g, animations: [] } as never;
        }
        if (url.includes('cottage.glb')) {
          const shellLod0 = new THREE.Group();
          shellLod0.name = 'cottage_LOD0';
          shellLod0.userData.ashfoxTier = 0;
          shellLod0.add(
            Object.assign(
              new THREE.Mesh(
                new THREE.BoxGeometry(4, 3, 4),
                new THREE.MeshStandardMaterial({ name: 'cot_wall' }),
              ),
              { name: 'cottage_mesh' },
            ),
          );
          const shellLod1 = new THREE.Group();
          shellLod1.name = 'cottage_LOD1';
          shellLod1.userData.ashfoxTier = 1;
          shellLod1.add(
            Object.assign(
              new THREE.Mesh(
                new THREE.BoxGeometry(4, 3, 4),
                new THREE.MeshStandardMaterial({ name: 'cot_wall' }),
              ),
              { name: 'cottage_lod1_voxels' },
            ),
          );
          const interior = new THREE.Group();
          interior.name = 'cottage_interior_props';
          interior.userData = {
            ashfoxRole: 'interior_props',
            cullDistanceM: 64,
          };
          const intMesh = new THREE.Mesh(
            new THREE.BoxGeometry(1, 1, 1),
            new THREE.MeshStandardMaterial({
              name: 'table',
              vertexColors: true,
            }),
          );
          intMesh.name = 'cottage_interior_mesh';
          interior.add(intMesh);
          g.add(shellLod0, shellLod1, interior);
          return { scene: g, animations: [] } as never;
        }
        if (url.includes('c_0_0.glb')) {
          g.userData.ashfoxLod = { sphere: [-224, 0, -224, 32] };
          const water = Object.assign(
            new THREE.Mesh(
              new THREE.PlaneGeometry(8, 8),
              new THREE.MeshBasicMaterial({ name: 'world_water' }),
            ),
            { name: 'c_0_0_water' },
          );
          g.add(water);
        }
        for (const t of [0, 1, 2]) {
          const tier = new THREE.Mesh(
            new THREE.BoxGeometry(4, 1, 4),
            new THREE.MeshBasicMaterial(),
          );
          tier.userData.ashfoxTier = t;
          g.add(tier);
        }
        return { scene: g, animations: [] } as never;
      },
    },
  });
  try {
    const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 1000);
    cam.position.set(-20, 10, -20);
    cam.updateMatrixWorld(true);
    const world = await runtime.loadWorld('https://cdn.example/worlds/p/perf5x.world.json', {
      camera: cam,
      structures: { cottage: 'https://cdn.example/structures/cottage.glb' },
      streamSidecars: false,
      enableAtmosphere: false,
    });
    await world.streamAround(cam, 152);
    const root = world.root;
    assert.equal(
      loadedUrls.some((u) => u.includes('c_3_3.glb')),
      true,
      'in-radius chunk loaded',
    );
    assert.equal(
      loadedUrls.some((u) => u.includes('c_0_0.glb')),
      false,
      'beyond-152m chunk skipped',
    );
    const hzMesh = root.getObjectByName('world_horizon')!.children[0] as THREE.Mesh;
    assert.equal(hzMesh.geometry.drawRange.count, 6, 'horizon draws only beyond-radius tile 0_0');

    // Verify zero detached exterior shell InstancedMeshes + 64m interior_props culling
    const instMeshes: THREE.InstancedMesh[] = [];
    root.traverse((o) => {
      if ((o as THREE.InstancedMesh).isInstancedMesh) instMeshes.push(o as THREE.InstancedMesh);
    });
    assert.equal(instMeshes.length, 0, 'no detached exterior shell instanced meshes');
    const cotHost = root.getObjectByName('structure_cot_a')!;
    assert.equal(cotHost.getObjectByName('cottage_LOD0'), undefined, 'shell omitted');
    const cotA = cotHost.getObjectByName('cottage_interior_props')!;
    assert.ok(cotA.getObjectByName('cottage_interior_mesh'), 'mounts full interior mesh');
    cam.position.set(0, 1, 0);
    world.update(0.016, cam);
    assert.equal(cotA.visible, true, 'interior_props visible at origin');
    cam.position.set(60, 1, 0);
    world.update(0.016, cam);
    assert.equal(cotA.visible, true, 'interior_props stays visible <= 64m');
    cam.position.set(66, 1, 0);
    world.update(0.016, cam);
    assert.equal(cotA.visible, false, 'interior_props culled > 64m');

    // Moving camera into c_0_0 streams c_0_0, binds its water, and unloads c_3_3 (> 152m + 32m)
    cam.position.set(-224, 10, -224);
    await world.streamAround(cam, 152);
    assert.ok(
      loadedUrls.some((u) => u.includes('c_0_0.glb')),
      'streamed c_0_0 on approach',
    );
    assert.equal(root.getObjectByName('c_3_3'), undefined, 'c_3_3 unloaded beyond drop radius');
    const streamedWater = root.getObjectByName('c_0_0_water') as THREE.Mesh;
    assert.ok(
      (streamedWater.material as THREE.ShaderMaterial).isShaderMaterial,
      'streamed water bound',
    );

    // Explicit chunk loading preserves all chunks for observation
    await Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
    assert.equal(world.getLoadedChunks().length, 2, 'all chunks loaded for observation');

    // buildChunkLodGroup handles direct extras.ashfoxTier root children
    const directChunk = new THREE.Group();
    directChunk.name = 'c_1_1';
    for (const t of [0, 1, 2]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
      m.userData.ashfoxTier = t;
      directChunk.add(m);
    }
    const chunkLod = buildChunkLodGroup(directChunk);
    assert.ok(chunkLod && chunkLod.levels.length === 3, 'supports direct extras.ashfoxTier');
  } finally {
    runtime.dispose();
  }
};

const run = async (): Promise<void> => {
  assertTuningAndPostEffects();
  assertCsmTexelSnapAndDeclarativeShadow();
  await assertRadiusStreamingAndInstancing();
};

registerTest(run());
