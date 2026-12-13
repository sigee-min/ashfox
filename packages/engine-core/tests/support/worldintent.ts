import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_WIRE_FIXTURE } from '../project/worldwirefix';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import { testCamera } from './worldatmo';

type CreateRuntime = (opts: {
  scene: THREE.Scene;
  loader: { loadAsync: (u: string) => Promise<{ scene: THREE.Group; animations: [] }> };
  renderer: Record<string, unknown>;
  manifest: { name: string; assets: unknown[] };
}) => {
  loadWorld: (
    id: string,
    opts: Record<string, unknown>,
  ) => Promise<{
    atmosphere?: unknown;
    setCamera: (camera: import('../../../library/sdk/spec/camera').ResolvedCamera) => void;
    setQuality: (tier: string) => void;
    dispose: () => void;
  }>;
  dispose: () => void;
};

export const verifyDisableAtmosphereOpt = async (
  exportsObj: Record<string, unknown>,
): Promise<void> => {
  const createRt = exportsObj.createAshfoxRuntime as CreateRuntime;
  return exerciseWorldIntent(createRt);
};

async function exerciseWorldIntent(createRt: CreateRuntime) {
  const rtScene = new THREE.Scene();
  const hGroup = new THREE.Group();
  hGroup.add(new THREE.Mesh(new THREE.BoxGeometry(4, 1, 4), new THREE.MeshStandardMaterial()));
  const fakeRenderer = {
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
  const world = await rt.loadWorld('test_world', {
    camera: lens,
    manifest: worldManifest,
    enableAtmosphere: false,
    renderer: fakeRenderer,
  });
  assert.equal(world.atmosphere, undefined);
  for (const fov of [33, 70]) {
    world.setCamera(testCamera(0, { fov }).camera);
    assert.equal(lens.fov, fov);
  }
  for (const tier of ['mobile', 'high', 'mobile'] as const) {
    world.setQuality(tier);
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
  rt.dispose();
}
