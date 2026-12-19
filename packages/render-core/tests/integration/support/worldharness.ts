import * as THREE from 'three';
import type { WorldObservationPayload } from '@ashfox/render-core/observation/contract';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_DYNAMICS,
  WetnessController,
} from '../../../../../packages/library/sdk/spec/wetness';
import {
  createWorldWeatherController,
  isWorldWaterMesh,
  mountAshfoxWorldWater,
} from '../../../../../packages/library/sdk/three/adapters/v185';
import { LookPostOutput } from '../../../../../packages/render-core/src/lookPost';
import { WorldObservationRenderer } from '../../../../../packages/render-core/src/worldRender';
import { renderSky, skyModes } from '../../../../../packages/engine-core/tests/support/skypixels';
import { auditWorldAtlas } from './terrainpixels';

export { verifyTerrainPixels } from './terrainpixels';
export { auditLifeShadow } from './worldlifeshadow';
export { createAshfoxRuntime } from '../../../../../packages/library/sdk/three/adapters/v185';

let renderer: WorldObservationRenderer | undefined;

/** Browser capture harness wrapping the canonical WorldObservationRenderer seam. */
export const renderWorldObservation = async (
  payload: WorldObservationPayload,
  width: number,
  height: number,
  withoutLife = false,
  atlasAudit = false,
  withoutRain = false,
): Promise<{
  readonly mime: 'image/png';
  readonly data: string;
  readonly quality: WorldObservationPayload['look']['quality'];
}> => {
  renderer ??= new WorldObservationRenderer(width, height);
  const frame = await renderer.capture(payload, width, height, {
    onPrepared:
      !withoutLife && !atlasAudit && !withoutRain
        ? undefined
        : ({ worldRoot, lifeGroup, weatherGroup }) => {
            if (withoutLife) lifeGroup.visible = false;
            if (withoutRain && weatherGroup) weatherGroup.visible = false;
            if (atlasAudit) auditWorldAtlas(worldRoot);
          },
  });
  return { ...frame, quality: payload.look.quality };
};

const PROBE_WIDTH = 96;
const PROBE_HEIGHT = 64;

const createProbeRenderer = (antialias = true): THREE.WebGLRenderer => {
  const renderer = new THREE.WebGLRenderer({
    antialias,
    preserveDrawingBuffer: true,
    alpha: true,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(1);
  renderer.setSize(PROBE_WIDTH, PROBE_HEIGHT, false);
  return renderer;
};

const readProbePixels = (renderer: THREE.WebGLRenderer): Uint8Array => {
  const pixels = new Uint8Array(PROBE_WIDTH * PROBE_HEIGHT * 4);
  const gl = renderer.getContext();
  gl.readPixels(0, 0, PROBE_WIDTH, PROBE_HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return pixels;
};

export function verifySkyPixels(): number {
  const renderer = new THREE.WebGLRenderer({ alpha: true });
  renderer.setSize(64, 48);
  const gl = renderer.getContext();
  const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
  const pixels = new Uint8Array(width * height * 4);
  try {
    for (const mode of skyModes) {
      renderSky(new THREE.Scene(), renderer, mode);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      if (gl.getError() !== gl.NO_ERROR) throw new Error(`${mode} WebGL error`);
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] !== 255) throw new Error(`${mode} pixel ${i / 4} alpha ${pixels[i + 3]}`);
        if (!pixels[i] && !pixels[i + 1] && !pixels[i + 2]) {
          throw new Error(`${mode} missing sky color at pixel ${i / 4}`);
        }
      }
    }
    return skyModes.length;
  } finally {
    renderer.dispose();
  }
}

export function countNonOpaqueWorldPixels(): number[] {
  const probe = createProbeRenderer();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  probe.setClearColor(0x334455, 1);
  try {
    return (['ultra', 'high', 'balanced', 'mobile'] as const).map(() => {
      probe.clear();
      probe.render(scene, camera);
      return readProbePixels(probe).filter((value, i) => i % 4 === 3 && value !== 255).length;
    });
  } finally {
    probe.dispose();
  }
}

/** Compare transparent rain against direct WebGL rendering with fog applied. */
export const verifyFoggedRainCoverage = (): {
  readonly foregroundPixels: number;
  readonly fogShiftMax: number;
  readonly maxChannelDelta: number;
} => {
  // Match LookPostOutput's non-MSAA linear target; reference encodes sRGB once per straight channel.
  const glRenderer = createProbeRenderer(false);
  glRenderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, PROBE_WIDTH / PROBE_HEIGHT, 0.1, 100);
  camera.position.set(40, 32, 64);
  camera.lookAt(0, 4, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();

  const wetness = new WetnessController(DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS);
  wetness.setWetness({ rainIntensity: 0.85, surfaceWetness: 0.85, puddleCoverage: 0.5 });
  const weather = createWorldWeatherController(scene, { quality: 'high', wetness });
  weather.update(1, 'noon', { x: 4.1, z: 2.85 }, camera, new THREE.Color('#7c98b8'), 'rain');
  const stats = weather.getStats();
  if (stats.visibleParticles <= 0) throw new Error('expected GPU rain particles');

  const refTarget = new THREE.WebGLRenderTarget(PROBE_WIDTH, PROBE_HEIGHT, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
  });
  const readLinearRef = (): Uint8Array => {
    const raw = new Uint16Array(PROBE_WIDTH * PROBE_HEIGHT * 4);
    glRenderer.setRenderTarget(refTarget);
    glRenderer.clear();
    glRenderer.render(scene, camera);
    glRenderer.readRenderTargetPixels(refTarget, 0, 0, PROBE_WIDTH, PROBE_HEIGHT, raw);
    glRenderer.setRenderTarget(null);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 4) {
      const a = Math.max(0, Math.min(1, THREE.DataUtils.fromHalfFloat(raw[i + 3]!)));
      out[i + 3] = Math.round(a * 255);
      if (a <= 1e-5) continue;
      for (let c = 0; c < 3; c++) {
        const s = Math.max(0, Math.min(1, THREE.DataUtils.fromHalfFloat(raw[i + c]!) / a));
        const enc = s <= 0.0031308 ? s * 12.92 : 1.055 * Math.pow(s, 1 / 2.4) - 0.055;
        out[i + c] = Math.round(enc * a * 255);
      }
    }
    return out;
  };

  const output = new LookPostOutput(glRenderer, scene);
  try {
    const unfogged = readLinearRef();

    scene.fog = new THREE.FogExp2(0xd89050, 0.25);
    const reference = readLinearRef();

    output.render(camera, { transparent: true, passes: { agx: false } });
    const observed = readProbePixels(glRenderer);

    let foregroundPixels = 0;
    let fogShiftMax = 0;
    let maxChannelDelta = 0;
    for (let i = 0; i < reference.length; i += 4) {
      if (reference[i + 3]! > 0) foregroundPixels++;
      for (let c = 0; c < 4; c++) {
        fogShiftMax = Math.max(fogShiftMax, Math.abs(reference[i + c]! - unfogged[i + c]!));
        maxChannelDelta = Math.max(maxChannelDelta, Math.abs(observed[i + c]! - reference[i + c]!));
      }
    }
    return { foregroundPixels, fogShiftMax, maxChannelDelta };
  } finally {
    refTarget.dispose();
    output.dispose();
    weather.dispose();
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

const createWaterProbeCamera = (x: number, y: number): THREE.PerspectiveCamera => {
  const camera = new THREE.PerspectiveCamera(46, PROBE_WIDTH / PROBE_HEIGHT, 0.25, 200);
  camera.position.set(x, 3, 12);
  camera.lookAt(x, y, 0);
  camera.updateMatrixWorld(true);
  return camera;
};

export const verifyNearbyWaterElevationParity = (): {
  readonly maxChannelDelta: number;
} => {
  const glRenderer = createProbeRenderer();
  const camA = createWaterProbeCamera(-24, 0);
  const camB = createWaterProbeCamera(24, 0.1);
  const reused = buildNearbyWaterScene();
  const fresh = buildNearbyWaterScene();
  const reusedWater = mountAshfoxWorldWater(reused.root);
  const freshWater = mountAshfoxWorldWater(fresh.root);
  try {
    reusedWater.update(1.2);
    reusedWater.prepareCamera(reused.scene, camA);
    glRenderer.render(reused.scene, camA);
    reusedWater.update(0);
    reusedWater.prepareCamera(reused.scene, camB);
    glRenderer.render(reused.scene, camB);
    const pixelsReused = readProbePixels(glRenderer);

    freshWater.update(1.2);
    freshWater.prepareCamera(fresh.scene, camB);
    glRenderer.render(fresh.scene, camB);
    const pixelsFresh = readProbePixels(glRenderer);

    let maxChannelDelta = 0;
    for (let i = 0; i < pixelsFresh.length; i++) {
      maxChannelDelta = Math.max(maxChannelDelta, Math.abs(pixelsReused[i]! - pixelsFresh[i]!));
    }
    return { maxChannelDelta };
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

/** Verify hidden-material depth/output parity and exception-safe post-pass restoration. */
export const verifyPostStateAndVisibility = () => {
  const gl = createProbeRenderer(false);
  const bg = new THREE.Color(0x224466);
  const scene = new THREE.Scene();
  scene.background = bg;
  const cam = new THREE.PerspectiveCamera(45, PROBE_WIDTH / PROBE_HEIGHT, 0.5, 40);
  cam.position.set(0, 0, 10);
  const recvMat = new THREE.MeshStandardMaterial({ color: 0x336699 });
  const recv = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), recvMat);
  const occlMat = new THREE.MeshStandardMaterial({ color: 0xee4422, visible: false });
  const occl = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 2), occlMat);
  occl.position.z = 3;
  const line = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial());
  scene.add(new THREE.AmbientLight(0xffffff, 1), recv, line);
  const out = new LookPostOutput(gl, scene, 'high');
  const snap = (debugView: 'depth' | 'final') => (
    out.render(cam, { debugView, passes: { history: false } }),
    readProbePixels(gl)
  );
  const delta = (a: Uint8Array, b: Uint8Array) =>
    a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i]!)), 0);
  const clearFn = gl.clear.bind(gl);
  const renderFn = gl.render.bind(gl);
  const cc = new THREE.Color();
  try {
    const [absentDepth, absentFinal] = [snap('depth'), snap('final')];
    const allocBase = out.getStats().targetAllocations;
    scene.add(occl);
    const hiddenDepthDelta = delta(absentDepth, snap('depth'));
    const hiddenFinalDelta = delta(absentFinal, snap('final'));
    occlMat.visible = true;
    const visibleDepthDelta = delta(absentDepth, snap('depth'));
    occlMat.visible = false;
    const rehiddenDepthDelta = delta(absentDepth, snap('depth'));
    const rehiddenFinalDelta = delta(absentFinal, snap('final'));
    occlMat.visible = true;
    const faults = (['clear2', 'tclear1', 'matprep', 'grender'] as const).filter((kind) => {
      const err = new Error(kind);
      let n = 0;
      let caught: unknown;
      gl.setClearColor(0x112233, 0.7);
      gl.autoClear = false;
      if (kind === 'clear2' || kind === 'tclear1') {
        gl.clear = (...a) => {
          if (++n === (kind === 'clear2' ? 2 : 1)) throw err;
          clearFn(...a);
        };
      } else if (kind === 'grender') {
        gl.render = (s, c) => {
          if (++n === 2) throw err;
          renderFn(s, c);
        };
      } else {
        gl.render = (s, c) => {
          n += 1;
          renderFn(s, c);
        };
        Object.defineProperty(occlMat, 'roughness', {
          configurable: true,
          get: () => {
            if (n === 1) throw err;
            return 0.5;
          },
        });
      }
      try {
        out.render(cam, { transparent: kind === 'tclear1', passes: { history: false } });
      } catch (e) {
        caught = e;
      } finally {
        gl.clear = clearFn;
        gl.render = renderFn;
        if (kind === 'matprep') {
          Reflect.deleteProperty(occlMat, 'roughness');
          occlMat.roughness = 0.5;
        }
      }
      const ok =
        caught === err &&
        recv.material === recvMat &&
        occl.material === occlMat &&
        line.visible &&
        scene.background === bg &&
        !gl.autoClear &&
        gl.getClearColor(cc).getHex() === 0x112233 &&
        Math.abs(gl.getClearAlpha() - 0.7) < 1e-6 &&
        gl.getRenderTarget() === null;
      out.render(cam, { transparent: kind === 'tclear1', passes: { history: false } });
      return !ok || out.getStats().passesExecuted <= 0;
    });
    return {
      hiddenDepthDelta,
      hiddenFinalDelta,
      visibleDepthDelta,
      rehiddenDepthDelta,
      rehiddenFinalDelta,
      allocDelta: out.getStats().targetAllocations - allocBase,
      faults,
    };
  } finally {
    recv.geometry.dispose();
    recvMat.dispose();
    occl.geometry.dispose();
    occlMat.dispose();
    line.geometry.dispose();
    line.material.dispose();
    out.dispose();
    gl.dispose();
  }
};
