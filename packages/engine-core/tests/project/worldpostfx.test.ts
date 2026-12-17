import assert from 'node:assert/strict';
import path from 'node:path';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { gradeTint, neutralGrade } from '../../../../packages/library/sdk/spec/grade';
import {
  WORLD_GRADE_LUT_DEFINES as grid,
  WorldGradeLut,
} from '../../../../packages/library/sdk/three/core/worldGradeLut';
import { gradeShader } from '../../src/sdk/grade';
import { WORLD_GRADE_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
import { gf, gv, probeSwitch, runBrowserModule, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: WorldGradeLut 3D half-float accuracy vs canonical neutralGrade/gradeTint,
// plus float3/vec3 gradeShader projection parity & per-tier post budget specs.
const luma = (c: readonly number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
function sampleLut(texture: THREE.Data3DTexture, rgb: readonly number[]): number[] {
  const { data, width: n } = texture.image;
  assert.ok(data instanceof Uint16Array);
  const axis = rgb.map(
    (x) =>
      (Math.log2(x + grid.ASHFOX_GRADE_SHADOW_OFFSET) * grid.ASHFOX_GRADE_UV_SCALE +
        grid.ASHFOX_GRADE_UV_OFFSET) *
        n -
      0.5,
  );
  const out = [0, 0, 0];
  for (let corner = 0; corner < 8; corner++) {
    let i = 0;
    let w = 1;
    axis.forEach((v, j) => {
      const hi = (corner >> j) & 1;
      i += Math.min(n - 1, Math.max(0, Math.floor(v) + hi)) * n ** j;
      w *= hi ? v - Math.floor(v) : 1 - (v - Math.floor(v));
    });
    for (let ch = 0; ch < 3; ch++)
      out[ch] = out[ch]! + w * THREE.DataUtils.fromHalfFloat(data[4 * i + ch]!);
  }
  return out;
}

{
  assert.equal(
    gradeShader('float3').replaceAll('float3', 'vec3'),
    gradeShader('vec3'),
    'HLSL/GLSL grade projection parity',
  );
  const neutral = [255, 255, 255] as const;
  const lut = new WorldGradeLut();
  for (const grade of [
    { contrast: 1, saturation: 1, coolRgb: neutral, warmRgb: neutral },
    { contrast: 1.1, saturation: 1.1, coolRgb: neutral, warmRgb: neutral },
    {
      contrast: 0.94,
      saturation: 1.08,
      coolRgb: [153, 201, 255] as const,
      warmRgb: [255, 213, 157] as const,
    },
  ]) {
    const tex = lut.resolve(grade);
    const cool = { r: 0, g: 0, b: 0 };
    const warm = { r: 0, g: 0, b: 0 };
    gradeTint({ r: grade.coolRgb[0], g: grade.coolRgb[1], b: grade.coolRgb[2] }, cool);
    gradeTint({ r: grade.warmRgb[0], g: grade.warmRgb[1], b: grade.warmRgb[2] }, warm);
    let last = -1;
    for (const v of [0, 0.01, 0.06, 0.18, 0.4, 1, 8, 128]) {
      const rgb = [v, v, v];
      const actual = sampleLut(tex, rgb);
      assert.ok(actual.every((c) => Number.isFinite(c) && c >= 0 && c <= 1));
      assert.ok(luma(actual) > last);
      last = luma(actual);
      const exp = { r: 0, g: 0, b: 0 };
      neutralGrade({ r: v, g: v, b: v }, cool, warm, grade.saturation, grade.contrast, exp);
      [exp.r, exp.g, exp.b].forEach((e, c) => assert.ok(Math.abs(e - actual[c]!) < 0.006));
    }
  }
  lut.dispose();
  for (const [tier, msaa, ao, bloom, volSteps] of [
    ['ultra', 4, 0.5, 5, 24],
    ['high', 4, 0.5, 3, 24],
    ['balanced', 2, 0.25, 3, 12],
    ['mobile', 0, 0, 2, 0],
  ] as [LookQualityTier, number, number, number, number][]) {
    const spec = LOOK_QUALITY_TIERS[tier];
    assert.deepEqual(
      [spec.msaaSamples, spec.gtaoScale, spec.bloomMips, spec.volumetricSteps],
      [msaa, ao, bloom, volSteps],
    );
  }
}

// 2. Real Chrome WebGL2 execution: grade/bloom GLSL + real Three.js sky, post-FX tiers, water resolve, look & error recovery.
interface PostFxReport {
  readonly skyPixels: Record<string, number[]>;
  readonly tierPixels: Record<string, { rgba: number[]; glErr: number }>;
  readonly lookEvLow: number[];
  readonly lookEvHigh: number[];
  readonly bloomWall: number[];
  readonly bloomLantern8x4: number[];
  readonly bloomLantern9x5: number[];
  readonly waterDisabledBlendRestored: boolean;
  readonly errorRestored: boolean;
  readonly resizeOk: boolean;
}

const BROWSER_POSTFX = `
import * as THREE from 'three';
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
  createWorldLighting,
  mountAshfoxWorldWater,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { THREE_V185_SHADERS } from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';
import { renderSky, skyModes } from './skypixels';

function readCanvasCenter(renderer: THREE.WebGLRenderer, w: number, h: number): number[] {
  const gl = renderer.getContext();
  const px = new Uint8Array(4);
  gl.readPixels(Math.floor(w / 2), Math.floor(h / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return Array.from(px);
}

function runBloomPrefilter(renderer: THREE.WebGLRenderer, width: number, height: number) {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const light = x < 4 ? 0.8 : x === width - 1 && y === height - 1 ? 2.0 : 0.0;
      data[o] = light; data[o + 1] = light; data[o + 2] = light;
      data[o + 3] = x === 4 && y === 0 ? 0.5 : 0.0;
    }
  }
  const srcTex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  srcTex.needsUpdate = true;
  const reflData = new Float32Array([2, 2, 2, 1]);
  const reflTex = new THREE.DataTexture(reflData, 1, 1, THREE.RGBAFormat, THREE.FloatType);
  reflTex.needsUpdate = true;
  const rt = new THREE.WebGLRenderTarget(2, 1, { type: THREE.FloatType, depthBuffer: false });
  const mat = new THREE.ShaderMaterial({
    vertexShader: THREE_V185_SHADERS.worldGradeVert,
    fragmentShader: THREE_V185_SHADERS.worldBloomFrag,
    defines: { ASHFOX_BLOOM_PREFILTER: 1, ASHFOX_POST_SSR: 1 },
    uniforms: {
      tBloomSource: { value: srcTex },
      tReflection: { value: reflTex },
      uBloomSize: { value: new THREE.Vector2(2, 1) },
      uBloomThreshold: { value: 0.88 },
      uBloomTexel: { value: new THREE.Vector2(1 / width, 1 / height) },
    },
  });
  const tri = new THREE.BufferGeometry();
  tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  const mesh = new THREE.Mesh(tri, mat);
  renderer.setRenderTarget(rt);
  renderer.render(mesh, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
  const out = new Float32Array(8);
  renderer.readRenderTargetPixels(rt, 0, 0, 2, 1, out);
  renderer.setRenderTarget(null);
  rt.dispose(); mat.dispose(); tri.dispose(); srcTex.dispose(); reflTex.dispose();
  return { wall: Array.from(out.slice(0, 4)), lantern: Array.from(out.slice(4, 8)) };
}

export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(64, 48);
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, p, v, f) => {
    throw new Error((gl.getProgramInfoLog(p) || '') + '\\n' + (gl.getShaderInfoLog(v) || '') + '\\n' + (gl.getShaderInfoLog(f) || ''));
  };
  const gl = renderer.getContext();

  // A. Sky modes (direct, mobile, balanced, high, ultra)
  const skyPixels: Record<string, number[]> = {};
  for (const mode of skyModes) {
    const scene = new THREE.Scene();
    renderSky(scene, renderer, mode);
    const err = gl.getError();
    if (err !== gl.NO_ERROR) throw new Error('Sky mode ' + mode + ' GL error ' + err);
    skyPixels[mode] = readCanvasCenter(renderer, 64, 48);
  }

  // B. Bloom prefilter real WebGL2 float readback on even (8x4) and odd (9x5) footprints
  const b84 = runBloomPrefilter(renderer, 8, 4);
  const b95 = runBloomPrefilter(renderer, 9, 5);

  // C. Full world post-FX + volumetrics + water resolve across all 4 quality tiers
  const tierPixels: Record<string, { rgba: number[]; glErr: number }> = {};
  let waterDisabledBlendRestored = false;
  let resizeOk = false;
  const worldState = {
    defaultStage: 'golden_hour',
    timeStages: [{
      stage: 'golden_hour', sunElevationDeg: 14, sunAzimuthDeg: 210,
      skyColor: '#4a76b8', horizonColor: '#e8c49a', fogColor: '#d8be9e',
      fogDensity: 0.002, ambientRgb: [0.85, 0.8, 0.72] as const,
    }],
    weatherPresets: [],
    nightLights: [{
      id: 'lamp0', sourceKind: 'fixture' as const, fixture: 'street_lamp',
      position: [0, 1.5, -6] as const, color: '#fed6aa', radius: 10, intensity: 12,
    }],
  };
  for (const quality of ['mobile', 'balanced', 'high', 'ultra'] as const) {
    renderer.setSize(64, 48);
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    root.userData.worldMeta = { worldState };
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ color: 0xccaa88, roughness: 0.5 }),
    );
    box.position.set(0, 0, -6);
    const water = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ name: 'world_water' }),
    );
    water.position.set(0, -1, -6);
    root.add(box, water);
    scene.add(root);
    const mounted = mountAshfoxWorldWater(scene);
    const cam = new THREE.PerspectiveCamera(50, 64 / 48, 0.25, 200);
    cam.position.set(0, 1, 2);
    cam.lookAt(0, 0, -6);
    cam.updateMatrixWorld();
    const lights = createWorldLighting(root, worldState, { quality });
    const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality });
    atmo.attach(root, cam);
    atmo.setEnabled(true);
    atmo.update(cam, 1 / 60);
    const post = createAshfoxWorldPost(renderer, scene, { quality });
    post.setEnabled(true);
    if (!post.render(cam)) throw new Error('post.render returned false for ' + quality);
    tierPixels[quality] = { rgba: readCanvasCenter(renderer, 64, 48), glErr: gl.getError() };
    if (quality === 'balanced') {
      renderer.setSize(80, 60);
      if (!post.render(cam)) throw new Error('post.render failed after resize');
      resizeOk = gl.getError() === gl.NO_ERROR;
      post.setEnabled(false);
      waterDisabledBlendRestored = (water.material as THREE.ShaderMaterial).blending === THREE.NormalBlending;
    }
    post.dispose(); atmo.dispose(); lights.dispose(); mounted.dispose();
    box.geometry.dispose(); (box.material as THREE.Material).dispose();
    water.geometry.dispose();
  }

  // D. Authored exposureEv changes rendered framebuffer pixels measurably
  const renderEv = (ev: number) => {
    renderer.setSize(64, 48);
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    root.userData.worldMeta = {
      worldState,
      atmosphere: {
        preset: 'golden_hour', sunElevationDeg: 25, sunAzimuthDeg: 180,
        sunKeyRgb: [1, 0.95, 0.9], skyBounceRgb: [0.4, 0.5, 0.7], groundBounceRgb: [100, 90, 80],
        fogColor: '#cfe0f0', fogDensity: 0.001, fogHeightFalloff: 0.01,
        clouds: { altitude: 200, coverage: 0.2 }, alpenglow: 0.2, mieHalo: 0.2,
        exposureEv: ev,
        grade: { warmRgb: [255, 230, 180], coolRgb: [190, 200, 255], contrast: 1.05, saturation: 1.05 },
        bloom: { threshold: 0.88, intensity: 0.25 }, blockLightRgb: [255, 200, 140], nightEmissiveGain: 1,
      },
    };
    const wall = new THREE.Mesh(
      new THREE.BoxGeometry(6, 6, 1),
      new THREE.MeshStandardMaterial({ color: 0x999999, roughness: 0.8 }),
    );
    wall.position.set(0, 0, -4);
    root.add(wall);
    scene.add(root);
    const cam = new THREE.PerspectiveCamera(50, 64 / 48, 0.25, 100);
    cam.lookAt(0, 0, -4);
    const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: 'balanced' });
    atmo.attach(root, cam);
    atmo.setEnabled(true);
    atmo.update(cam, 1 / 60);
    const post = createAshfoxWorldPost(renderer, scene, { quality: 'balanced' });
    post.setEnabled(true);
    post.render(cam);
    const px = readCanvasCenter(renderer, 64, 48);
    post.dispose(); atmo.dispose(); wall.geometry.dispose(); (wall.material as THREE.Material).dispose();
    return px;
  };
  const lookEvLow = renderEv(-1.5);
  const lookEvHigh = renderEv(1.5);

  // E. Error recovery restores renderer target, autoClear, toneMapping, and camera layers
  const errScene = new THREE.Scene();
  const boom = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  boom.onBeforeRender = () => { throw new Error('injected draw failure'); };
  errScene.add(boom);
  const restoreRt = new THREE.WebGLRenderTarget(16, 16);
  renderer.setRenderTarget(restoreRt);
  renderer.toneMapping = THREE.ReinhardToneMapping;
  renderer.autoClear = false;
  const errCam = new THREE.PerspectiveCamera();
  const errPost = createAshfoxWorldPost(renderer, errScene, { quality: 'balanced' });
  errPost.setEnabled(true);
  let threw = false;
  try { errPost.render(errCam); } catch (e) { threw = /injected draw failure/.test(String(e)); }
  const errorRestored =
    threw &&
    renderer.getRenderTarget() === restoreRt &&
    renderer.autoClear === false &&
    renderer.toneMapping === THREE.ReinhardToneMapping &&
    errCam.layers.mask === 1;
  errPost.dispose(); restoreRt.dispose(); boom.geometry.dispose(); (boom.material as THREE.Material).dispose();
  renderer.setRenderTarget(null);
  renderer.dispose();
  return {
    skyPixels,
    tierPixels,
    lookEvLow,
    lookEvHigh,
    bloomWall: b84.wall,
    bloomLantern8x4: b84.lantern,
    bloomLantern9x5: b95.lantern,
    waterDisabledBlendRestored,
    errorRestored,
    resizeOk,
  };
}
`;

const runAll = async (): Promise<void> => {
  // Real WebGL2 probes for gradeShader('vec3') (extractBloom, displayLinear) and ashfoxLinearToSrgb.
  const linearToSrgbFn = WORLD_GRADE_FRAGMENT_GLSL.match(
    /vec3 ashfoxLinearToSrgb\([^)]*\)\s*\{[^}]+\}/,
  )![0];
  const gradeProbes = [
    `vec4(extractBloom(vec3(8.0), 1.25), 1.0)`,
    `vec4(extractBloom(vec3(0.99), 1.25), 1.0)`,
    `vec4(displayLinear(vec3(0.5, 0.25, 0.1), vec3(255.0), vec3(255.0), 1.0, 1.0, 0.0), 1.0)`,
    `vec4(displayLinear(vec3(1.0, 4.0, 65504.0), vec3(255.0), vec3(255.0), 1.0, 1.0, 15.0), 1.0)`,
    `vec4(ashfoxLinearToSrgb(vec3(0.002, 0.18, 0.9)), 1.0)`,
  ];
  const [gRows] = await runWebgl2Probes([
    {
      label: 'world-grade-srgb',
      glsl: `${gradeShader('vec3')}\n${linearToSrgbFn}`,
      main: probeSwitch(gradeProbes),
      count: gradeProbes.length,
    },
  ]);
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(gRows![0]![c]! - 6.75) < 1e-4, 'extractBloom HDR');
  assert.deepEqual(gRows![1]!.slice(0, 3), [0, 0, 0], 'extractBloom below threshold');
  assert.ok(gRows![2]!.slice(0, 3).every((v) => Number.isFinite(v) && v > 0 && v < 1));
  assert.ok(
    gRows![3]!.slice(0, 3).every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
    'HDR clamp finite',
  );
  [0.002, 0.18, 0.9].forEach((v, c) => {
    const expected = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    assert.ok(Math.abs(gRows![4]![c]! - expected) < 1e-3, `ashfoxLinearToSrgb ch${c}`);
  });

  const report = await runBrowserModule<PostFxReport>(
    BROWSER_POSTFX,
    undefined,
    path.resolve(__dirname, '../support'),
  );
  for (const [mode, px] of Object.entries(report.skyPixels)) {
    assert.ok(px[3]! === 255 && luma(px) > 10, `sky mode ${mode} rendered non-black: ${px}`);
  }
  for (const [tier, { rgba, glErr }] of Object.entries(report.tierPixels)) {
    assert.equal(glErr, 0, `${tier} zero GL errors`);
    assert.ok(luma(rgba) > 5, `${tier} rendered non-black: ${rgba}`);
  }
  assert.ok(
    luma(report.lookEvHigh) > luma(report.lookEvLow) + 20,
    `higher exposureEv brightens output: ${report.lookEvLow} -> ${report.lookEvHigh}`,
  );
  assert.deepEqual(
    report.bloomWall.slice(0, 3),
    [0, 0, 0],
    'below-threshold wall produces zero bloom',
  );
  const expected84 = (2 - 0.88 + (1 - 0.88)) / 16;
  const expected95 = (2 - 0.88 + (1 - 0.88)) / 25;
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(report.bloomLantern8x4[c]! - expected84) < 1e-3, `8x4 bloom ch${c}`);
    assert.ok(Math.abs(report.bloomLantern9x5[c]! - expected95) < 1e-3, `9x5 bloom ch${c}`);
  }
  assert.equal(report.waterDisabledBlendRestored, true);
  assert.equal(report.errorRestored, true);
  assert.equal(report.resizeOk, true);
  console.log(
    'worldpostfx: grade LUT + real WebGL2 sky, bloom, post tiers & error recovery verified',
  );
};

registerTest(runAll());
