import assert from 'node:assert/strict';
import * as THREE from 'three';
import { VOLUMETRIC } from '../../../../library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../library/sdk/spec/look';
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  createWorldLighting,
  getActiveWorldPostLook,
} from '../../../../library/sdk/three/adapters/v185';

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
    getContext: () => ({ getInternalformatParameter: () => new Int32Array() }),
    render: (scene: THREE.Scene, camera: THREE.Camera) => {
      camera.updateMatrixWorld();
      if (scene !== world) {
        const mesh = scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
        draws.push({ material: mesh.material, target });
        return;
      }
      for (const light of getActiveWorldPostLook(scene)?.volume.csm?.lights ?? []) {
        if (light.shadow.map) continue;
        const depthTexture = new THREE.DepthTexture(1, 1);
        depthTexture.compareFunction = THREE.LessEqualCompare;
        light.shadow.map = new THREE.WebGLRenderTarget(1, 1, { depthTexture });
      }
    },
  } as unknown as THREE.WebGLRenderer;
  return { renderer, draws, size };
}

function checkVolumetricTargets(
  draws: ReturnType<typeof renderRecorder>['draws'],
  quality: Exclude<LookQualityTier, 'mobile'>,
): THREE.WebGLRenderTarget {
  const tier = LOOK_QUALITY_TIERS[quality];
  assert.equal(draws[0]!.material.name, 'AshfoxWorldGtao');
  const { material: volume, target: reduced } = draws[1]!;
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
  const bytes = { ultra: 806 * 453 * 8, high: 511 * 287 * 8, balanced: 390 * 219 * 8 };
  assert.equal(reduced.width * reduced.height * 8, bytes[quality]);
  assert.equal(grade.uniforms.tVolumeColor!.value, reduced.texture);
  assert.equal(grade.uniforms.tVolumeDepth!.value, volume.uniforms.tVolumeDepth!.value);
  assert.equal(draws[2]!.material.name, 'AshfoxBloomPrefilter');
  assert.equal(draws[2]!.material.uniforms.tBloomSource!.value, grade.uniforms.tDiffuse!.value);
  return reduced;
}

export function assertVolumetricPost(): void {
  for (const quality of ['ultra', 'high', 'balanced', 'mobile'] as const) {
    const { world, camera, atmosphere, lights } = volumeFixture(quality);
    const { renderer, draws, size } = renderRecorder(world);
    const post = createAshfoxWorldPost(renderer, world, { quality });
    post.setEnabled(true);
    post.render(camera);
    const tier = LOOK_QUALITY_TIERS[quality];
    assert.equal(tier.volumetricSteps, { ultra: 24, high: 24, balanced: 12, mobile: 0 }[quality]);
    const ao = tier.gtaoScale ? 2 : 0;
    const added = quality === 'mobile' ? 0 : 1;
    assert.equal(draws.length, 2 * tier.bloomMips + ao + added);
    const targets = new Set(draws.map((draw) => draw.target).filter(Boolean));
    assert.equal(targets.size, tier.bloomMips + ao / 2 + added);
    assert.equal(draws.filter((draw) => draw.material.name === 'AshfoxVolumetrics').length, added);
    if (quality !== 'mobile') {
      const target = checkVolumetricTargets(draws, quality);
      let disposed = 0;
      target.addEventListener('dispose', () => {
        disposed++;
      });
      const integrate = draws[1]!.material;
      const phase = integrate.uniforms.uJitterPhase!.value;
      for (let frame = 0; frame < VOLUMETRIC.jitterSequenceLength; frame++) post.render(camera);
      assert.equal(integrate.uniforms.uJitterPhase!.value, phase, 'finite jitter sequence repeats');
      size.set(129, 131);
      post.render(camera);
      assert.equal(disposed, 1, 'resize releases the reduced target');
    }
    post.dispose();
    atmosphere.dispose();
    lights.dispose();
  }
}
