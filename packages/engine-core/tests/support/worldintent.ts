import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_WIRE_FIXTURE } from '../project/worldwirefix';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import type { AshfoxWorldHandle } from '../../../library/sdk/three/core/worldTypes';
import { testCamera } from './worldatmo';

type IntentWorld = Pick<AshfoxWorldHandle, 'atmosphere' | 'post' | 'setCamera' | 'dispose'> & {
  setQuality(tier: string): void;
};

type CreateRuntime = (opts: {
  scene: THREE.Scene;
  loader: { loadAsync: (u: string) => Promise<{ scene: THREE.Group; animations: [] }> };
  renderer: Record<string, unknown>;
  manifest: { name: string; assets: unknown[] };
}) => {
  loadWorld: (id: string, opts: Record<string, unknown>) => Promise<IntentWorld>;
  dispose: () => void;
};

export const verifyWorldIntent = async (exportsObj: Record<string, unknown>): Promise<void> => {
  const createRt = exportsObj.createAshfoxRuntime as CreateRuntime;
  return exerciseWorldIntent(createRt);
};

function addWaterBodies(group: THREE.Group) {
  return [0, 1].map((bodyIndex) => {
    const normalMap = new THREE.Texture();
    const material = new THREE.MeshStandardMaterial({ name: 'world_water', normalMap });
    material.userData.ashfoxWater = { bodyIndex };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), material);
    mesh.name = 'water_' + bodyIndex;
    group.add(mesh);
    return { name: mesh.name, normalMap };
  });
}

function verifyTierChanges(
  world: IntentWorld,
  scene: THREE.Scene,
  bodies: ReturnType<typeof addWaterBodies>,
) {
  for (const [tier, atmo, post] of [
    ['high', true, true],
    ['mobile', true, false],
    ['high', false, true],
    ['mobile', false, false],
  ] as const) {
    world.atmosphere!.setEnabled(atmo);
    world.post!.setEnabled(post);
    world.setQuality(tier);
    assert.equal(world.atmosphere?.isAttached(), true);
    assert.equal(world.atmosphere?.isActive(), atmo);
    assert.equal(world.post?.isEnabled(), post);
    for (const { name, normalMap } of bodies) {
      const mesh = scene.getObjectByName(name);
      assert.ok(mesh instanceof THREE.Mesh && mesh.material instanceof THREE.ShaderMaterial);
      const uniforms = mesh.material.uniforms;
      assert.equal(uniforms.uRippleMap?.value, normalMap);
      assert.equal(uniforms.uHasRippleMap?.value, 1);
      assert.equal(
        uniforms.uWaterCausticOctaves?.value,
        LOOK_QUALITY_TIERS[tier].waterCausticOctaves,
      );
    }
  }
}

async function exerciseWorldIntent(createRt: CreateRuntime) {
  const rtScene = new THREE.Scene();
  const hGroup = new THREE.Group();
  hGroup.add(new THREE.Mesh(new THREE.BoxGeometry(4, 1, 4), new THREE.MeshStandardMaterial()));
  const bodies = addWaterBodies(hGroup);
  const fakeRenderer = {
    shadowMap: { enabled: false },
    getContext: () => ({ getInternalformatParameter: () => new Int32Array() }),
    setClearColor: () => undefined,
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
  };
  const rt = createRt({
    scene: rtScene,
    loader: { loadAsync: async () => ({ scene: hGroup, animations: [] }) },
    renderer: fakeRenderer,
    manifest: { name: 'test', assets: [] },
  });
  const worldManifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'test_world',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    horizonFile: 'horizon.glb',
    chunks: [],
    worldState: { defaultStage: 'noon', timeStages: [], weatherPresets: [] },
  };
  const lens = new THREE.PerspectiveCamera();
  await verifyUnattached(rt, rtScene, lens, worldManifest);
  const attached = await rt.loadWorld('test_world', {
    camera: lens,
    manifest: worldManifest,
    quality: 'high',
  });
  verifyTierChanges(attached, rtScene, bodies);
  attached.atmosphere!.detach();
  attached.setQuality('high');
  assert.equal(attached.atmosphere, undefined);
  assert.equal(attached.post?.isEnabled(), false);
  attached.dispose();
  rt.dispose();
}

async function verifyUnattached(
  rt: ReturnType<CreateRuntime>,
  rtScene: THREE.Scene,
  lens: THREE.PerspectiveCamera,
  worldManifest: object,
) {
  const world = await rt.loadWorld('test_world', {
    camera: lens,
    manifest: worldManifest,
    enableAtmosphere: false,
  });
  assert.equal(world.atmosphere, undefined);
  for (const fov of [33, 70]) {
    world.setCamera(testCamera(0, { fov }).camera);
    assert.equal(lens.fov, fov);
  }
  for (const tier of ['mobile', 'high', 'mobile'] as const) {
    world.setQuality(tier);
    assert.equal(world.atmosphere, undefined);
    assert.equal(world.post, undefined);
    const lights = rtScene.getObjectsByProperty('isPointLight', true);
    assert.equal(lights.length, LOOK_QUALITY_TIERS[tier].maxPointLights);
    world.setQuality(tier);
    assert.equal(rtScene.getObjectsByProperty('isPointLight', true)[0], lights[0]);
  }
  assert.throws(() => world.setQuality('constructor'), /Invalid quality/);
  world.dispose();
  world.setQuality('high');
  world.dispose();
  assert.equal(rtScene.children.length, 0);
}
