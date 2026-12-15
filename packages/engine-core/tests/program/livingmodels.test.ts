import { generateRuntimeSdk } from '../../src/sdk';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_FAUNA_CLIPS, WORLD_VEHICLE_MODELS } from '../support/propmodel';
import {
  worldModelBindings,
  worldLifeModels,
  worldModelFiles,
} from '../../../../packages/library/sdk/spec/lifeModels';
import {
  createWorldLifeController,
  type AshfoxWorldLifeMeta,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { realNpcKit } from '../support/npckit';
import { LIFE } from '../support/worldlife';

const traffic = (['sedan', 'taxi', 'van'] as const).flatMap((kind) =>
  Array.from({ length: 12 }, (_, i) => ({
    kind,
    model: WORLD_VEHICLE_MODELS[kind],
    id: kind + i,
    color: i % 2 ? 0xffcc44 : 0x3388ff,
    speedMps: 6,
    points: [
      [0, 1, 0],
      [0, 1, 50],
      [50, 1, 50],
    ] as const,
    stages: ['noon', 'night'],
  })),
);
const meta: AshfoxWorldLifeMeta = {
  ambientEmitters: [],
  residents: [],
  residentModels: [],
  animals: ['cow', 'chicken', 'sheep'].flatMap((species) =>
    Array.from({ length: 12 }, (_, i) => ({
      ...LIFE.animals[0]!,
      species,
      feed: species === 'chicken' ? 'peck' : 'graze',
      scale: species === 'chicken' ? 0.44 : species === 'cow' ? 1.22 : 0.84,
      id: species + i,
    })),
  ),
  flocks: [...LIFE.flocks, { ...LIFE.flocks[0]!, id: 'gulls' }],
  vehicles: traffic,
};

function testLifeBindings(ids: readonly string[]) {
  assert.deepEqual(ids, [
    'chicken',
    'cow',
    'flock_bird',
    'parked_sedan',
    'parked_van',
    'sheep',
    'urban_taxi',
  ]);
  const livestock = { species: 'flock_bird', feed: 'graze', scale: 0.42 };
  assert.deepEqual(worldLifeModels({ animals: [livestock] }), ['flock_bird']);
  for (const model of [undefined, null, '', '../bad', 'a.b', '2bad']) {
    assert.throws(() => worldLifeModels({ flocks: [{ model }] }), /Invalid flock model/);
  }
  const repeated = [{ model: 'tern' }, { model: 'tern' }, { model: 'lark' }];
  for (const flocks of [repeated, [...repeated].reverse()]) {
    assert.deepEqual(
      worldModelBindings({ flocks }),
      ['lark', 'tern'].map((id) => ({ id, clips: ['glide', 'flap'], scale: 0.42 })),
    );
    assert.throws(
      () => worldLifeModels({ flocks, animals: [{ ...livestock, species: 'tern' }] }),
      /Conflicting life model tern/,
    );
    assert.throws(
      () => worldLifeModels({ flocks, vehicles: [{ model: 'tern', kind: 'cart' }] }),
      /Conflicting life model tern/,
    );
  }
  const three = generateRuntimeSdk('three')[0]!.content;
  assert.ok(three.includes('worldModelBindings'));
  assert.ok(!three.includes('flock_bird'));
  for (const target of ['godot', 'unity'] as const) {
    const sdk = generateRuntimeSdk(target)
      .map((file) => file.content)
      .join('\n');
    for (const id of ids) assert.ok(!sdk.includes('npcs/' + id + '.glb'));
    for (const suffix of ['.glb', '.bat.bin', '.bat.json']) assert.ok(sdk.includes(suffix));
    assert.ok(!sdk.includes('@ashfox:life-'));
    assert.ok(!sdk.includes('flock_bird'));
  }
  const animal = { species: 'elk', feed: 'browse', scale: 1.6 };
  const vehicle = { kind: 'utility', model: 'wagon' };
  const custom = worldModelBindings({ animals: [animal, animal], vehicles: [vehicle] });
  assert.deepEqual(custom, [
    { id: 'elk', clips: ['walk', 'browse'], scale: 1.6 },
    { id: 'wagon', clips: [], scale: 1 },
  ]);
  assert.deepEqual(custom.map(worldModelFiles), [['glb', 'bat', 'batMeta'], ['glb']]);
  assert.throws(
    () => worldLifeModels({ animals: [animal, { ...animal, scale: 2 }] }),
    /Conflicting/,
  );
  assert.throws(() => worldLifeModels({ vehicles: [{ ...vehicle, model: '../bad' }] }), /vehicle/);
}

async function run() {
  assert.throws(() => worldLifeModels({ animals: [{ species: 'unknown' }] }), /livestock/);
  assert.throws(() => worldLifeModels({ vehicles: [{ kind: 'unknown' }] }), /vehicle/);
  const ids = worldLifeModels(meta);
  assert.equal(worldModelBindings(meta).flatMap(worldModelFiles).length, 15);
  testLifeBindings(ids);
  const kit = await realNpcKit(worldModelBindings(meta));
  assert.equal(kit.vehicles.size, 3);
  for (const [id, clips] of Object.entries(WORLD_FAUNA_CLIPS)) {
    const asset = kit.archetypes.get(id)!;
    assert.equal(asset.crowd.fps, 15);
    for (const name of clips) assert.ok(asset.crowd.clips[name]!.frameCount > 1);
  }
  const root = new THREE.Group();
  const controller = createWorldLifeController(root, meta, { npcs: kit });
  controller.update(0.5, 'noon');
  const meshes: THREE.InstancedMesh[] = [];
  root.traverseVisible((o) => {
    if (o instanceof THREE.InstancedMesh) meshes.push(o);
  });
  assert.equal(meshes.length, 7);
  const resources = inspectMeshes(meshes);
  assert.equal(meshes.filter((m) => m.customDepthMaterial).length, 4);
  assert.equal(meshes.find((m) => m.name === 'ashfoxWorldBirds')!.count, 14);
  const lights = meshes
    .filter((m) => !m.customDepthMaterial)
    .map((mesh) => {
      const shader = { ...THREE.ShaderLib.standard, uniforms: {} } as Parameters<
        THREE.Material['onBeforeCompile']
      >[0];
      (mesh.material as THREE.Material).onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      return shader.uniforms.uVehLights!;
    });
  assert.ok(lights.every((l) => l.value === 0));
  controller.update(0.25, 'night');
  assert.ok(lights.every((l) => l.value === 1));
  const released = new Set<unknown>();
  for (const resource of resources) {
    const record = () => {
      assert.ok(!released.has(resource));
      released.add(resource);
    };
    if (resource instanceof THREE.InstancedMesh) resource.addEventListener('dispose', record);
    else if (resource instanceof THREE.Texture) resource.addEventListener('dispose', record);
    else resource.addEventListener('dispose', record);
  }
  controller.dispose();
  controller.dispose();
  assert.equal(released.size, resources.size);
  assert.equal(root.children.length, 0);
}

function inspectMeshes(meshes: readonly THREE.InstancedMesh[]) {
  const resources = new Set<
    THREE.Material | THREE.Texture | THREE.BufferGeometry | THREE.InstancedMesh
  >();
  for (const mesh of meshes) {
    assert.equal(Array.isArray(mesh.material), false, 'one draw per compiled model');
    assert.ok(mesh.castShadow && mesh.receiveShadow);
    assert.ok(mesh.geometry.getAttribute('aAshfoxWetExposure'));
    const colors = mesh.instanceColor!;
    assert.notDeepEqual(colors.array.slice(0, 3), colors.array.slice(3, 6));
    const mat = mesh.material as THREE.MeshStandardMaterial;
    resources.add(mesh).add(mesh.geometry).add(mat);
    const shader = { ...THREE.ShaderLib.standard, uniforms: {} } as Parameters<
      THREE.Material['onBeforeCompile']
    >[0];
    mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    if (mesh.customDepthMaterial) {
      assert.ok(mesh.customDistanceMaterial);
      const depth = { ...THREE.ShaderLib.depth, uniforms: {} } as Parameters<
        THREE.Material['onBeforeCompile']
      >[0];
      mesh.customDepthMaterial.onBeforeCompile(depth, {} as THREE.WebGLRenderer);
      assert.equal(depth.uniforms.uBatTex?.value, shader.uniforms.uBatTex?.value);
      assert.match(depth.vertexShader, /ashfoxSkinPos/);
      assert.ok(shader.uniforms.uBatTex?.value instanceof THREE.DataTexture);
      resources
        .add(mesh.customDepthMaterial)
        .add(mesh.customDistanceMaterial)
        .add(shader.uniforms.uBatTex.value);
    } else {
      assert.ok(shader.uniforms.uVehLamps?.value instanceof THREE.Texture);
      assert.ok(mesh.geometry.getAttribute('aVehLamp').array.includes(1));
      assert.ok(mat.map);
    }
  }
  return resources;
}

const pending = run();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
