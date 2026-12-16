import assert from 'node:assert/strict';
import * as THREE from 'three';
import { VOLUMETRIC } from '../../../../packages/library/sdk/spec/ambient';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  createWorldLighting,
  getActiveWorldPostLook,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { mockFramebufferBlit } from './csmrenderer';

const HALO_FAR = {
  id: 'far',
  sourceKind: 'fixture',
  fixture: 'street_lamp',
  position: [0, 3, -37],
  color: '#fed6aa',
  radius: 10,
  intensity: 8,
} as const;

function volumeFixture(quality: LookQualityTier) {
  const world = new THREE.Scene();
  const root = new THREE.Group();
  world.add(root);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.2, 250);
  const state = {
    defaultStage: 'golden_hour',
    timeStages: [
      {
        stage: 'golden_hour',
        sunElevationDeg: 10,
        sunAzimuthDeg: 0,
        skyColor: '#9bb1de',
        horizonColor: '#ead3b2',
        fogColor: '#d6cabb',
        fogDensity: 0.003,
        ambientRgb: [0.9, 0.8, 0.7],
      },
    ] as const,
    weatherPresets: [],
    nightLights: [HALO_FAR, { ...HALO_FAR, id: 'near', position: [0, 1, -8] as const }],
  };
  root.userData.worldMeta = { worldState: state };
  const lights = createWorldLighting(root, state, { quality });
  const atmosphere = createAshfoxWorldAtmosphere(world, undefined, { quality });
  atmosphere.attach(root, camera);
  atmosphere.setEnabled(true);
  atmosphere.update(camera, 1 / 60);
  return { world, camera, atmosphere, lights };
}

function renderRecorder(world: THREE.Scene) {
  const draws: { material: THREE.ShaderMaterial; target: THREE.WebGLRenderTarget | null }[] = [];
  const sceneDraws: { target: THREE.WebGLRenderTarget; postDrawCount: number }[] = [];
  const gl = mockFramebufferBlit(() => {});
  let target: THREE.WebGLRenderTarget | null = null;
  const size = new THREE.Vector2(1920, 1080);
  const renderer = {
    toneMapping: THREE.NoToneMapping,
    autoClear: true,
    shadowMap: { enabled: true },
    capabilities: {},
    setRenderTarget: (next: THREE.WebGLRenderTarget | null) => {
      target = next;
    },
    getRenderTarget: () => target,
    getSize: (out: THREE.Vector2) => out.copy(size),
    properties: { get: (rt: object) => ({ __webglFramebuffer: rt }) },
    getContext: () => gl,
    render: (scene: THREE.Scene, camera: THREE.Camera) => {
      camera.updateMatrixWorld();
      if (scene !== world && scene.name !== 'ashfoxWaterPass') {
        const mesh = scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
        draws.push({ material: mesh.material, target });
        return;
      }
      assert.ok(target);
      if (scene.name === 'ashfoxWaterPass') assert.notEqual(scene, world);
      sceneDraws.push({ target, postDrawCount: draws.length });
      for (const light of getActiveWorldPostLook(scene)?.volume.csm?.lights ?? []) {
        if (light.shadow.map) continue;
        const depthTexture = new THREE.DepthTexture(1, 1);
        depthTexture.compareFunction = THREE.LessEqualCompare;
        light.shadow.map = new THREE.WebGLRenderTarget(1, 1, { depthTexture });
      }
    },
  } as unknown as THREE.WebGLRenderer;
  return { renderer, draws, sceneDraws, size };
}

function checkReflectionPasses(
  { draws, sceneDraws }: ReturnType<typeof renderRecorder>,
  quality: LookQualityTier,
): number {
  const tier = LOOK_QUALITY_TIERS[quality];
  const expected = tier.ssrScale
    ? [...Array(tier.ssrHizLevels).fill('AshfoxHiZ'), 'AshfoxSsr']
    : [];
  const start = sceneDraws[1]!.postDrawCount;
  const passes = draws.slice(start, start + expected.length);
  assert.deepEqual(
    passes.map(({ material }) => material.name),
    expected,
  );
  if (tier.ssrScale) {
    const water = sceneDraws[1]!.target;
    const trace = passes.at(-1)!;
    assert.equal(trace.material.uniforms.tDepth!.value, water.depthTexture);
    assert.equal(trace.material.uniforms.tScene!.value, water.texture);
    assert.ok(trace.target);
    assert.equal(draws.at(-1)!.material.uniforms.tReflection!.value, trace.target.texture);
  }
  return expected.length;
}

function checkVolumetricTargets(
  { draws, sceneDraws }: ReturnType<typeof renderRecorder>,
  quality: Exclude<LookQualityTier, 'mobile'>,
  reflections: number,
): THREE.WebGLRenderTarget {
  const tier = LOOK_QUALITY_TIERS[quality];
  const { material: volume, target: reduced } = draws[0]!;
  assert.equal(draws[1 + reflections]!.material.name, 'AshfoxWorldGtao');
  const grade = draws.at(-1)!.material;
  const resolved = grade.uniforms.tDiffuse!.value.image;
  if (quality === 'high') assert.ok(resolved.width >= 1020 && resolved.height >= 573);
  assert.equal(volume.name, 'AshfoxVolumetrics');
  assert.equal(volume.defines.ASHFOX_VOLUME_STEPS, tier.volumetricSteps);
  assert.equal(volume.defines.ASHFOX_VOLUME_HALOS, tier.haloLightsMax);
  assert.equal(volume.defines.ASHFOX_SHADOW_COMPARE, 1);
  assert.equal(volume.uniforms.uShadowCount!.value, tier.csmCascades);
  assert.equal(volume.uniforms.uHaloCount!.value, 2);
  assert.equal(volume.uniforms.uHaloSphere!.value[0].z, -8);
  assert.equal(grade.defines.ASHFOX_POST_VOLUME, 1);
  assert.ok(reduced && resolved);
  assert.equal(reduced.texture.type, THREE.HalfFloatType);
  assert.equal(reduced.depthBuffer, false);
  assert.equal(reduced.texture.format, THREE.RGBAFormat);
  assert.deepEqual(
    [reduced.width, reduced.height],
    [
      Math.floor(resolved.width * tier.volumetricScale),
      Math.floor(resolved.height * tier.volumetricScale),
    ],
  );
  const bytes = { ultra: 800 * 450 * 8, high: 517 * 291 * 8, balanced: 392 * 220 * 8 };
  assert.equal(reduced.width * reduced.height * 8, bytes[quality]);
  assert.equal(grade.uniforms.tVolumeColor!.value, reduced.texture);
  assert.deepEqual(
    sceneDraws.map((draw) => draw.postDrawCount),
    [0, 1],
  );
  const opaque = sceneDraws[0]!.target;
  const water = sceneDraws[1]!.target;
  assert.ok(opaque.depthTexture);
  assert.notEqual(water.depthTexture, opaque.depthTexture);
  assert.equal(volume.uniforms.tVolumeDepth!.value, opaque.depthTexture);
  assert.equal(draws[1 + reflections]!.material.uniforms.tSceneDepth!.value, opaque.depthTexture);
  assert.equal(grade.uniforms.tVolumeDepth!.value, opaque.depthTexture);
  assert.equal(grade.uniforms.tDiffuse!.value, water.texture);
  const prefilter = draws[2 + reflections]!.material;
  assert.equal(prefilter.name, 'AshfoxBloomPrefilter');
  assert.equal(prefilter.uniforms.tBloomSource!.value, grade.uniforms.tDiffuse!.value);
  return reduced;
}

export function assertVolumetricPost(): void {
  for (const quality of ['ultra', 'high', 'balanced', 'mobile'] as const) {
    const { world, camera, atmosphere, lights } = volumeFixture(quality);
    const water = new THREE.Mesh(
      new THREE.PlaneGeometry(4, 4),
      new THREE.ShaderMaterial({ depthWrite: false }),
    );
    water.position.z = -5;
    world.add(water);
    world.userData.__ashfoxWaterPostRegistry = {
      meshes: new Set([water]),
      mats: new Set([water.material]),
    };
    const recorder = renderRecorder(world);
    const { renderer, draws, size } = recorder;
    const post = createAshfoxWorldPost(renderer, world, { quality });
    post.setEnabled(true);
    post.render(camera);
    const tier = LOOK_QUALITY_TIERS[quality];
    assert.equal(tier.volumetricSteps, { ultra: 24, high: 24, balanced: 12, mobile: 0 }[quality]);
    const ao = tier.gtaoScale ? 2 : 0;
    const reflections = checkReflectionPasses(recorder, quality);
    const volume = quality === 'mobile' ? 0 : 1;
    assert.equal(draws.length, 2 * tier.bloomMips + ao + volume + reflections);
    const targets = new Set(draws.map((draw) => draw.target).filter(Boolean));
    assert.equal(targets.size, tier.bloomMips + ao / 2 + volume + reflections);
    assert.equal(draws.filter((draw) => draw.material.name === 'AshfoxVolumetrics').length, volume);
    if (quality !== 'mobile') {
      const target = checkVolumetricTargets(recorder, quality, reflections);
      let disposed = 0;
      target.addEventListener('dispose', () => {
        disposed++;
      });
      const integrate = draws[0]!.material;
      const phase = integrate.uniforms.uJitterPhase!.value;
      for (let frame = 0; frame < VOLUMETRIC.jitterSequenceLength; frame++) post.render(camera);
      assert.equal(integrate.uniforms.uJitterPhase!.value, phase, 'finite jitter sequence repeats');
      size.set(129, 131);
      post.render(camera);
      assert.equal(disposed, 1, 'resize releases the reduced target');
    }
    post.dispose();
    water.geometry.dispose();
    water.material.dispose();
    atmosphere.dispose();
    lights.dispose();
  }
}
