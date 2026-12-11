import * as THREE from 'three';
import type { WorldObservationPayload } from '@ashfox/render-core/observation/contract';
import {
  isWorldWaterMesh,
  mountAshfoxWorldWater,
} from '../../../../../library/sdk/three/adapters/v185';
import { createRainStreaks } from '../../../../../packages/render-core/src/worldLook';
import { ObservationOutput } from '../../../../../packages/render-core/src/worldOutput';
import { WorldObservationRenderer } from '../../../../../packages/render-core/src/worldRender';
import { auditWorldAtlas } from './worldatlasaudit';

export { ObservationStage } from '../../../../../packages/render-core/src/worldLook';
export { auditLifeShadow } from './worldlifeshadow';

let renderer: WorldObservationRenderer | undefined;

/** Browser capture harness wrapping the canonical WorldObservationRenderer seam. */
export const renderWorldObservation = async (
  payload: WorldObservationPayload,
  width: number,
  height: number,
  withoutLife = false,
  atlasAudit = false,
): Promise<{ readonly mime: 'image/png'; readonly data: string }> => {
  renderer ??= new WorldObservationRenderer(width, height);
  if (!withoutLife && !atlasAudit) return renderer.capture(payload, width, height);
  return renderer.capture(payload, width, height, {
    onPrepared: ({ worldRoot, lifeGroup }) => {
      if (withoutLife) lifeGroup.visible = false;
      if (atlasAudit) auditWorldAtlas(worldRoot);
    },
  });
};

/**
 * Compares a fogged transparent rainy draw through ObservationOutput against a native-sRGB
 * WebGLRenderer draw so fog_fragment and colorspace_fragment stay in the same color space.
 */
export const verifyFoggedRainTransparentSrgb = (): {
  readonly foregroundPixels: number;
  readonly fogShiftMax: number;
  readonly maxChannelDelta: number;
} => {
  const width = 96;
  const height = 64;
  const canvas = document.createElement('canvas');
  const glRenderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: true,
  });
  glRenderer.outputColorSpace = THREE.SRGBColorSpace;
  glRenderer.setPixelRatio(1);
  glRenderer.setSize(width, height, false);
  glRenderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, width / height, 0.1, 100);
  camera.position.set(40, 32, 64);
  camera.lookAt(0, 4, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  const material = new THREE.LineBasicMaterial({
    color: 0xd8e4f0,
    transparent: true,
    depthWrite: false,
  });
  const rain = createRainStreaks(camera, 0.85, 5, material);
  if (!rain) throw new Error('expected rain streaks');
  scene.add(rain);

  const readPixels = (): Uint8Array => {
    const out = new Uint8Array(width * height * 4);
    const gl = glRenderer.getContext();
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  };

  try {
    glRenderer.render(scene, camera);
    const unfogged = readPixels();

    scene.fog = new THREE.FogExp2(0x7c98b8, 0.08);
    glRenderer.render(scene, camera);
    const nativeSrgb = readPixels();

    const output = new ObservationOutput();
    output.bindRoot(scene);
    output.renderTransparent(glRenderer, scene, camera);
    const observed = readPixels();

    let foregroundPixels = 0;
    let fogShiftMax = 0;
    let maxChannelDelta = 0;
    for (let i = 0; i < nativeSrgb.length; i += 4) {
      if (nativeSrgb[i + 3]! > 0) foregroundPixels++;
      for (let c = 0; c < 4; c++) {
        fogShiftMax = Math.max(fogShiftMax, Math.abs(nativeSrgb[i + c]! - unfogged[i + c]!));
        maxChannelDelta = Math.max(
          maxChannelDelta,
          Math.abs(observed[i + c]! - nativeSrgb[i + c]!),
        );
      }
    }
    return { foregroundPixels, fogShiftMax, maxChannelDelta };
  } finally {
    rain.geometry.dispose();
    material.dispose();
    glRenderer.dispose();
  }
};

const buildNearbyWaterScene = (): {
  readonly scene: THREE.Scene;
  readonly root: THREE.Group;
  readonly waterA: THREE.Mesh;
  readonly waterB: THREE.Mesh;
  readonly dispose: () => void;
} => {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x5588bb);
  const root = new THREE.Group();
  const geo = new THREE.PlaneGeometry(20, 20);
  geo.rotateX(-Math.PI / 2);
  const matA = new THREE.MeshStandardMaterial({ name: 'world_water', color: 0x2266aa });
  const matB = new THREE.MeshStandardMaterial({ name: 'world_water', color: 0x2266aa });
  const waterA = new THREE.Mesh(geo, matA);
  waterA.name = 'chunk_a_water';
  waterA.position.set(-24, 0, 0);
  const waterB = new THREE.Mesh(geo, matB);
  waterB.name = 'chunk_b_water';
  waterB.position.set(24, 0.1, 0);
  const pillarGeo = new THREE.BoxGeometry(4, 6, 4);
  const pillarMatA = new THREE.MeshBasicMaterial({ color: 0xdd3333 });
  const pillarMatB = new THREE.MeshBasicMaterial({ color: 0x22cc55 });
  const pillarA = new THREE.Mesh(pillarGeo, pillarMatA);
  pillarA.position.set(-24, 3.2, -6);
  const pillarB = new THREE.Mesh(pillarGeo, pillarMatB);
  pillarB.position.set(24, 3.3, -6);
  root.add(waterA, waterB, pillarA, pillarB);
  scene.add(root);
  return {
    scene,
    root,
    waterA,
    waterB,
    dispose: () => {
      geo.dispose();
      pillarGeo.dispose();
      matA.dispose();
      matB.dispose();
      pillarMatA.dispose();
      pillarMatB.dispose();
    },
  };
};

/**
 * Verifies that invalidating planar water reflections resets `lastWaterY` hysteresis so
 * independent stills over nearby distinct water elevations (< 0.15 m apart) match a fresh mount.
 */
export const verifyNearbyWaterElevationParity = (): {
  readonly waterYA: number;
  readonly waterYBReused: number;
  readonly waterYBFresh: number;
  readonly maxChannelDelta: number;
} => {
  const width = 96;
  const height = 64;
  const canvas = document.createElement('canvas');
  const glRenderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: true,
  });
  glRenderer.outputColorSpace = THREE.SRGBColorSpace;
  glRenderer.setPixelRatio(1);
  glRenderer.setSize(width, height, false);

  const camA = new THREE.PerspectiveCamera(46, width / height, 0.25, 200);
  camA.position.set(-24, 3, 12);
  camA.lookAt(-24, 0, 0);
  camA.updateMatrixWorld(true);
  camA.updateProjectionMatrix();

  const camB = new THREE.PerspectiveCamera(46, width / height, 0.25, 200);
  camB.position.set(24, 3, 12);
  camB.lookAt(24, 0.1, 0);
  camB.updateMatrixWorld(true);
  camB.updateProjectionMatrix();

  const readPixels = (): Uint8Array => {
    const out = new Uint8Array(width * height * 4);
    const gl = glRenderer.getContext();
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  };

  const reused = buildNearbyWaterScene();
  const fresh = buildNearbyWaterScene();
  const reusedWater = mountAshfoxWorldWater(reused.root);
  const freshWater = mountAshfoxWorldWater(fresh.root);
  try {
    reusedWater.update(1.2);
    reusedWater.renderReflection(glRenderer, reused.scene, camA);
    glRenderer.render(reused.scene, camA);
    const waterYA = Number(
      (reused.waterA.material as THREE.ShaderMaterial).uniforms.uWaterY?.value ?? NaN,
    );

    reusedWater.invalidateReflection();
    reusedWater.update(0);
    reusedWater.renderReflection(glRenderer, reused.scene, camB);
    glRenderer.render(reused.scene, camB);
    const waterYBReused = Number(
      (reused.waterB.material as THREE.ShaderMaterial).uniforms.uWaterY?.value ?? NaN,
    );
    const pixelsReused = readPixels();

    freshWater.update(1.2);
    freshWater.renderReflection(glRenderer, fresh.scene, camB);
    glRenderer.render(fresh.scene, camB);
    const waterYBFresh = Number(
      (fresh.waterB.material as THREE.ShaderMaterial).uniforms.uWaterY?.value ?? NaN,
    );
    const pixelsFresh = readPixels();

    let maxChannelDelta = 0;
    for (let i = 0; i < pixelsFresh.length; i++) {
      maxChannelDelta = Math.max(maxChannelDelta, Math.abs(pixelsReused[i]! - pixelsFresh[i]!));
    }
    return { waterYA, waterYBReused, waterYBFresh, maxChannelDelta };
  } finally {
    reusedWater.dispose();
    freshWater.dispose();
    reused.dispose();
    fresh.dispose();
    glRenderer.dispose();
  }
};

const readFreshWaterFrame = async (
  payload: WorldObservationPayload,
  width: number,
  height: number,
): Promise<string> => {
  const fresh = new WorldObservationRenderer(width, height);
  try {
    return (await fresh.capture(payload, width, height)).data;
  } finally {
    fresh.dispose();
  }
};

/** Shares the opaque/transparent captures between ripple disposal and fresh-frame parity. */
export const verifyWaterScopeTextureDisposal = async (
  opaquePayload: WorldObservationPayload,
  transparentPayload: WorldObservationPayload,
  width: number,
  height: number,
): Promise<{
  readonly hasRipple: boolean;
  readonly disposedDuringReuse: number;
  readonly disposedAfterScopeChange: number;
  readonly opaquePng: string;
  readonly reusedPng: string;
  readonly freshPng: string;
}> => {
  const obs = new WorldObservationRenderer(width, height);
  let ripple: THREE.Texture | null = null;
  let disposedCount = 0;
  try {
    const opaque = await obs.capture(opaquePayload, width, height, {
      onPrepared: ({ worldRoot }) => {
        worldRoot.traverse((obj) => {
          if (ripple || !isWorldWaterMesh(obj)) return;
          const mat = (Array.isArray(obj.material) ? obj.material[0] : obj.material) as
            THREE.ShaderMaterial | undefined;
          const tex = mat?.uniforms?.uRippleMap?.value as THREE.Texture | null | undefined;
          if (tex) {
            ripple = tex;
            tex.addEventListener('dispose', () => {
              disposedCount += 1;
            });
          }
        });
      },
    });
    const reused = await obs.capture(transparentPayload, width, height);
    const disposedDuringReuse = disposedCount;
    const freshPng = await readFreshWaterFrame(transparentPayload, width, height);
    // The manifest URL identifies a scope. The query selects a new scope on the same asset server.
    const replacement = new URL(transparentPayload.manifestUrl);
    replacement.searchParams.set('scope', 'replacement');
    await obs.capture({ ...transparentPayload, manifestUrl: replacement.href }, width, height);
    return {
      hasRipple: Boolean(ripple),
      disposedDuringReuse,
      disposedAfterScopeChange: disposedCount,
      opaquePng: opaque.data,
      reusedPng: reused.data,
      freshPng,
    };
  } finally {
    obs.dispose();
  }
};
