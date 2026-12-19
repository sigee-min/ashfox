import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  computeBilateralDepthWeight,
  computeCascadeDepthBias,
  computeCascadePenumbraUv,
  computeCloudShadowTransmittance,
  computeHenyeyGreensteinPhase,
  computeLinearPenumbraMeters,
  computeShaftStep,
  validateSunVisibilityConfig,
} from '../../../../packages/library/sdk/spec/sunVisibility/index';
import sunVisVectors from '../../../../packages/library/sdk/spec/sunVisibility/vectors.json';
import { emitSunVisibilityShader } from '../../../../packages/library/sdk/shader-core/sunVisibility/emit';
import { compileSunVisibilityIr } from '../../src/sdk/sunVisibility/index';
import type { AshfoxWorldManifest } from '../../../../packages/library/sdk/three/core/worldTypes';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { NOON, baseAtmosphere, makeStreetLamps, testCamera } from '../support/worldatmo';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

const noon = { ...NOON };
const golden = { ...NOON, stage: 'golden_hour', sunElevationDeg: 16 };
const night = { ...NOON, stage: 'night', sunElevationDeg: -14 };
const manifest: AshfoxWorldManifest = {
  ...WORLD_WIRE_FIXTURE,
  id: 'csm_stream',
  size: 192,
  chunkSize: 64,
  chunksPerAxis: 3,
  horizonFile: 'horizon.glb',
  chunks: [0, 1, 2].map((cx) => ({
    cx,
    cz: 0,
    boundsMin: [cx * 64 - 96, 0, -96],
    boundsMax: [cx * 64 - 32, 16, -32],
    heightMin: 0,
    heightMax: 16,
  })),
  worldState: {
    defaultStage: 'golden_hour',
    timeStages: [noon, golden, night],
    weatherPresets: [],
    nightLights: makeStreetLamps(40),
    urbanStageLighting: true,
    maxPointLights: 32,
  },
  atmosphere: baseAtmosphere({
    preset: 'golden_hour',
    sunElevationDeg: 16,
    sunKeyRgb: [1.08, 0.837, 0.449],
    groundBounceRgb: [138, 111, 79],
    exposureEv: -0.5,
  }),
};

// Real Chrome WebGL2 execution: exposure persistence across stages + all 4 tiers shadow/post lifecycle.
const BROWSER_CSM_STREAM = `
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../../packages/library/sdk/spec/look';
import {
  createAshfoxRuntime,
  createAshfoxWorldAtmosphere,
  createWorldLighting,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { SunVisibilityPass } from '../../../../packages/library/sdk/three/core/sunVisibility/index';
import type { AshfoxWorldManifest } from '../../../../packages/library/sdk/three/core/worldTypes';

${THREE_TEST_PRELUDE}
export async function run(arg: { manifest: AshfoxWorldManifest; cameraSpawn: any }) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(64, 48);
  renderer.shadowMap.enabled = true;
  failOnShaderError(renderer);
  const gl = renderer.getContext();

  const expScene = new THREE.Scene();
  const expCam = new THREE.PerspectiveCamera(46, 64 / 48, 0.25, 500);
  const runtime = createAshfoxRuntime({
    scene: expScene,
    camera: expCam,
    renderer,
    loader: {
      loadAsync: async () => ({
        scene: Object.assign(new THREE.Group(), {
          children: [new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial())],
        }),
        animations: [],
      } as never),
    },
  });
  const world = await runtime.loadWorld(arg.manifest.id, {
    manifest: { ...arg.manifest, cameraSpawn: arg.cameraSpawn },
    streamSidecars: false,
  });
  const stageExposures: number[] = [];
  for (const stage of ['golden_hour', 'noon', 'night'] as const) {
    world.setTimeStage(stage);
    world.render(expCam);
    stageExposures.push(renderer.toneMappingExposure);
  }
  world.dispose();
  const restoredExposure = renderer.toneMappingExposure;
  runtime.dispose();

  {
    const warmScene = new THREE.Scene(), warmRoot = new THREE.Group();
    warmScene.add(warmRoot);
    const warmBox = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    warmRoot.add(warmBox);
    const warmAtmo = createAshfoxWorldAtmosphere(warmScene, renderer, { quality: 'mobile' });
    warmAtmo.attach(warmRoot, expCam); warmAtmo.setEnabled(true); warmAtmo.update(expCam, 0.1);
    renderer.render(warmScene, expCam);
    warmAtmo.dispose(); warmBox.geometry.dispose(); warmBox.material.dispose();
  }

  const tierResults: Record<string, {
    glErr: number; incompleteZeroShadow: boolean; incompleteLit: boolean;
    completedFullShadow: boolean; reassignedSlot: boolean; activeMapsAfterMove: number; leakedTextures: number;
    sunVisOk: boolean;
  }> = {};
  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [LookQualityTier, (typeof LOOK_QUALITY_TIERS)[LookQualityTier]][]) {
    const baseTextures = renderer.info.memory.textures;
    const scene = new THREE.Scene(), root = new THREE.Group();
    scene.add(root);
    const camera = new THREE.PerspectiveCamera(46, 64 / 48, 0.25, 500);
    camera.position.set(0, 5, 20); camera.lookAt(0, 0, 0);
    const casters = [0, 1].map((i) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(12, 12, 12), new THREE.MeshStandardMaterial());
      mesh.position.set(i * 2, 3, 20); mesh.castShadow = true; mesh.frustumCulled = false;
      root.add(mesh); return mesh;
    });
    const lighting = createWorldLighting(root, { ...arg.manifest.worldState!, defaultStage: 'night' }, { quality: tier });
    const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: tier });
    let incompleteZeroShadow = true, incompleteLit = true, completedFullShadow = true, reassignedSlot = true, activeMapsAfterMove = 0, sunVisOk = true;
    try {
      atmo.attach(root, camera); atmo.setEnabled(true); atmo.update(camera, 0.1);
      lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      const slots = root.getObjectByName('ashfoxWorldLights')!.children.filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight);
      const previouslyShadowed = slots.filter((l) => l.castShadow);
      if (spec.pointShadowFacesPerFrame > 0 && spec.pointShadowFacesPerFrame < 6) {
        incompleteZeroShadow = previouslyShadowed.every((l) => l.shadow.intensity === 0);
        incompleteLit = previouslyShadowed.every((l) => l.intensity > 0);
      }
      for (let frame = 1; frame <= 6; frame++) {
        atmo.update(camera, 1 / 60); lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      }
      completedFullShadow = previouslyShadowed.every((l) => l.shadow.intensity === 1 && !l.shadow.needsUpdate);
      const priorPos = previouslyShadowed.map((l) => l.position.toArray());
      const priorMaps = previouslyShadowed.map((l) => l.shadow.map);
      camera.position.z = 25; camera.lookAt(0, 0, 0); atmo.update(camera, 0.1);
      if (spec.shadowedPointLights > 0) {
        const moved = previouslyShadowed.some(
          (l, i) =>
            l.position.x !== priorPos[i]![0] ||
            l.position.y !== priorPos[i]![1] ||
            l.position.z !== priorPos[i]![2],
        );
        const keptMembershipAndMaps = previouslyShadowed.every(
          (l, i) => l.castShadow && l.visible && l.shadow.map === priorMaps[i],
        );
        reassignedSlot = moved && keptMembershipAndMaps;
      }
      lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      activeMapsAfterMove = slots.filter((l) => l.shadow.map).length;
      if (tier !== 'mobile') {
        const sv = new SunVisibilityPass(tier);
        const depthTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        depthTex.needsUpdate = true;
        const shaftRt = sv.renderShafts(renderer, camera, depthTex, 64, 48);
        const m = sv.getMetrics();
        sunVisOk = Boolean(shaftRt && m.shaftRenderCount > 0 && m.totalBytes > 0);
        depthTex.dispose();
        sv.dispose();
      }
    } finally {
      atmo.dispose(); lighting.dispose();
      for (const c of casters) { c.geometry.dispose(); c.material.dispose(); }
    }
    tierResults[tier] = {
      glErr: gl.getError(), incompleteZeroShadow, incompleteLit, completedFullShadow,
      reassignedSlot, activeMapsAfterMove, leakedTextures: renderer.info.memory.textures - baseTextures, sunVisOk,
    };
  }
  renderer.dispose();
  return { stageExposures, restoredExposure, tierResults };
}
`;

registerTest(
  (async () => {
    const cameraSpawn = testCamera(126.75, { preset: 'fixed_exposure', ev_compensation: 0.25 });
    const res = await runBrowserModule<{
      stageExposures: number[];
      restoredExposure: number;
      tierResults: Record<
        LookQualityTier,
        {
          glErr: number;
          incompleteZeroShadow: boolean;
          incompleteLit: boolean;
          completedFullShadow: boolean;
          reassignedSlot: boolean;
          activeMapsAfterMove: number;
          leakedTextures: number;
          sunVisOk: boolean;
        }
      >;
    }>(BROWSER_CSM_STREAM, { manifest, cameraSpawn }, path.resolve(__dirname, '../support'));
    assert.deepEqual(res.stageExposures, [2 ** 127, 2 ** 127, 2 ** 127]);
    assert.equal(res.restoredExposure, 1);
    for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [
      LookQualityTier,
      (typeof LOOK_QUALITY_TIERS)[LookQualityTier],
    ][]) {
      const r = res.tierResults[tier];
      assert.deepEqual(
        [
          r.glErr,
          r.incompleteZeroShadow,
          r.incompleteLit,
          r.completedFullShadow,
          r.reassignedSlot,
          r.activeMapsAfterMove,
          r.leakedTextures,
          r.sunVisOk,
        ],
        [0, true, true, true, true, spec.shadowedPointLights, 0, true],
        tier,
      );
    }
    assert.throws(() => validateSunVisibilityConfig({ tier: 'bogus' }));
    assert.throws(() => validateSunVisibilityConfig({ tier: 'high', solarAngularRadiusRad: NaN }));
    const ir = compileSunVisibilityIr(undefined, undefined, 'high');
    assert.equal(ir.tierSpec.blockerTaps, 8);
    for (const p of sunVisVectors.penumbra)
      assert.ok(
        Math.abs(
          computeLinearPenumbraMeters(p.blockerM, p.receiverM, p.angularRadiusRad, p.maxM) -
            p.expectedM,
        ) < 1e-5,
        p.label,
      );
    for (const b of sunVisVectors.bias)
      assert.ok(
        Math.abs(computeCascadeDepthBias(b.texelWidthM, b.depthSpanM) - b.expected) < 1e-5,
        b.label,
      );
    for (const u of sunVisVectors.penumbraUv)
      assert.ok(
        Math.abs(
          computeCascadePenumbraUv(
            u.penumbraM,
            u.orthoWidthM,
            u.texelSize,
            u.minTexels,
            u.maxTexels,
          ) - u.expected,
        ) < 1e-5,
        u.label,
      );
    for (const c of sunVisVectors.clouds)
      assert.ok(
        Math.abs(
          computeCloudShadowTransmittance(
            c.pos as [number, number, number],
            c.sunDir as [number, number, number],
            c.altM,
            c.cover,
            c.density,
            c.storm,
            c.clockS,
            c.wind[0]!,
            c.wind[1]!,
            c.layers,
          ) - c.expected,
        ) < 1e-5,
        c.label,
      );
    for (const s of sunVisVectors.shafts) {
      const ph = computeHenyeyGreensteinPhase(s.cosTheta, s.g);
      const [ds, nt] = computeShaftStep(s.sunVis, s.cloudTrans, ph, s.ext, s.stepM, s.viewTrans);
      assert.ok(
        Math.abs(ph - s.phase) < 1e-5 &&
          Math.abs(ds - s.dScatter) < 1e-5 &&
          Math.abs(nt - s.nextTrans) < 1e-5,
        s.label,
      );
    }
    for (const w of sunVisVectors.bilateral)
      assert.ok(
        Math.abs(computeBilateralDepthWeight(w.centerM, w.sampleM, w.sigmaM) - w.expected) < 1e-5,
        w.label,
      );
    const repo = path.resolve(__dirname, '../../../..');
    const core = fs.readFileSync(
      path.join(repo, 'packages/library/sdk/shader-core/sunVisibility/sunVisibility.core.glsl'),
      'utf8',
    );
    for (const [d, rel] of [
      ['glsl', 'packages/library/sdk/three/adapters/v185/shaders/sunVisibility/sunVisibility.glsl'],
      [
        'gdshader',
        'packages/library/sdk/godot/adapters/v4/shaders/sunVisibility/sun_visibility.gdshaderinc',
      ],
      ['hlsl', 'packages/library/sdk/unity/adapters/v6/shaders/sunVisibility/SunVisibility.hlsl'],
    ] as const) {
      assert.equal(
        fs.readFileSync(path.join(repo, rel), 'utf8'),
        emitSunVisibilityShader(core, d),
        rel,
      );
    }
    console.log('csmstream: real WebGL2 multi-tier shadows & post verified');
  })(),
);
