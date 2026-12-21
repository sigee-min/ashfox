import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_TUNING,
  WetnessController,
  weatherRainTarget,
} from '../../../../packages/library/sdk/spec';
import { DEFAULT_POST_FILM_GRADE } from '../../../../packages/library/sdk/spec/post';
import { atmosphereFromLook } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import * as lookWire from '../../../../packages/library/sdk/spec/lookWire';
import { queryChunkWetExposure } from '../../../../packages/library/sdk/spec/wetness';
import {
  createAshfoxWorldAtmosphere,
  type AshfoxWorldChunkHandle,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { resolveLook } from '../../src/compiler/look/resolve';
import { presetSchemas } from '../../src/project/world/presetSchema';
import { buildGodotWire, buildUnityWire } from '../../src/sdk/worldWire';
import { environment } from '../../src/compiler/world/weather';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { sampleSandRipples } from '../../src/textures/surface/materials/architectural';
import {
  calibrateDiffuse,
  nyquistFreq,
  rgbLuma,
} from '../../src/textures/surface/materials/shared';
import { surfaceKernels } from '../../src/textures/surface/surfaceField';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { district } from '../support/district';
import { parseGlb, readAccessor } from '../support/glb';
import { testWorldAmbient } from '../support/look';
import { registerTest } from '../support/pending';
import { compileWorldBundlePayload } from '../support/worldatmo';
import { STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';

// 1. WetnessController physics + _SKY_EDGE GLB attribute + roof occlusion lookup.
{
  const ctrl = new WetnessController();
  assert.deepEqual(ctrl.getState(), DEFAULT_WETNESS_STATE);
  ctrl.setTargetRain(weatherRainTarget({ ...environment.profiles.rain, precipIntensity: 0.72 }));
  const soaked = ctrl.update(240);
  assert.ok(soaked.surfaceWetness > 0.95 && soaked.puddleCoverage > 0.5);
  ctrl.setTargetRain(0);
  const drying = ctrl.update(45);
  assert.ok(drying.rainIntensity < 0.01 && drying.surfaceWetness < soaked.surfaceWetness);
  const cl = ctrl.setWetness({ rainIntensity: 9, surfaceWetness: -4, puddleCoverage: NaN });
  assert.deepEqual([cl.rainIntensity, cl.surfaceWetness], [1, 0]);

  const prod = district();
  const hf = prod.heightfield;
  const toChunk = (v: number) => Math.floor((v + hf.size * 0.5) / hf.chunkSize);
  const firstPlace = prod.settlements.flatMap((s) => s.placements)[0]!;
  const settleChunk = buildWorldChunkArtifact(
    prod,
    toChunk(firstPlace.position[0]),
    toChunk(firstPlace.position[2]),
  );
  const { doc, bin } = parseGlb(settleChunk.glbBytes);
  const expAccIdx = doc.meshes.find((m) => m.primitives[0]?.attributes._SKY_EDGE !== undefined)!
    .primitives[0]!.attributes._SKY_EDGE!;
  const rawVec4 = readAccessor(doc, bin, expAccIdx);
  const vals = Array.from({ length: rawVec4.length / 4 }, (_, i) =>
    Math.round(rawVec4[i * 4 + 1]! * 255),
  );
  assert.ok(vals.includes(0) && vals.includes(255));

  const chunk = {
    cx: 1,
    cz: 1,
    boxColliders: [{ min: [2, 4, 2], max: [10, 5, 10], kind: 'structure' as const }],
  } as unknown as AshfoxWorldChunkHandle;
  const manifest = { size: 64, chunkSize: 32 };
  assert.equal(queryChunkWetExposure(chunk, manifest, 6, 1.2, 6), 0);
  assert.equal(queryChunkWetExposure(chunk, manifest, 6, 5.2, 6), 1);
  assert.equal(queryChunkWetExposure(chunk, manifest, 13, 1.2, 13), 1);

  // N3: omission, explicit zero, bounds/wire diagnostics, round-trip & native emitters.
  const ex = presetSchemas.look_preset.example;
  const base = ex.replace(/^\s*(grade_(sat|shadow|highlight)\w*|wet_\w+) = .*;\n/gm, '');
  const p = { offset: 0, line: 1, column: 1 };
  const ref = {
    preset: { kind: 'design' as const, alias: 'ex', path: './ex.ashfox', design: 'Example' },
    span: { start: p, end: p },
  };
  const ld = (s: string) =>
    resolveLook(ref, 'w', (f) => (f.endsWith('ex.ashfox') ? s : undefined)).look;
  const [om, zr] = [ld(base), ld(ex.replace(/= (1|0\.65|0\.55|0\.12);/g, '= 0;'))];
  const at = atmosphereFromLook(zr);
  lookWire.checkWorldAtmosphere(at);
  const w = { warmRgb: [255, 255, 255], coolRgb: [255, 255, 255] };
  const { wetRoughnessFloor } = WETNESS_TUNING;
  const zG = { ...w, saturation: 0, shadowFade: 0, highlightFade: 0, wetRoughnessFloor: 0 };
  const oG = { ...w, ...DEFAULT_POST_FILM_GRADE, wetRoughnessFloor };
  assert.deepEqual([om.grade, zr.grade, lookWire.readResolvedLook(zr).grade], [oG, zG, zG]);
  assert.equal(lookWire.readResolvedLook({ ...om, grade: w }).grade.saturation, undefined);
  for (const kv of 'grade_saturation=2.5,grade_shadow_fade=-0.1,grade_highlight_fade=1.2,wet_roughness_floor=-0.05'.split(
    ',',
  )) {
    const [k, v] = kv.split('=') as [string, string];
    assert.throws(
      () => ld(base.replace('block_light =', `${k} = ${v}; block_light =`)),
      new RegExp(k),
    );
  }
  assert.throws(
    () => lookWire.readResolvedLook({ ...om, grade: { ...oG, saturation: 2.1 } }),
    /saturation/,
  );
  assert.throws(
    () => lookWire.checkWorldAtmosphere({ ...at, grade: { ...at.grade, wetRoughnessFloor: 1.5 } }),
    /wetRoughnessFloor/,
  );
  const [gd, cs] = [buildGodotWire(), buildUnityWire()];
  for (const k of ['saturation', 'shadowFade', 'highlightFade', 'wetRoughnessFloor'])
    assert.ok(gd.includes(`"${k}"`) && cs.includes(`"${k}"`), k);
}

// 2. Real Chrome WebGL2 execution of wetness, shore-wetness & PBR ripple kernels + puddle targets.
const pD = (i: string, x: string) =>
  `export design ${i} : weather_preset { label = ${i}; climates = [temperate]; fog = 1; wind = 1; cloud = 1; precipitation = rain; intensity = 1; wetness = 1; ripple_rate = 1; ${x} }`;
const pA = (s: string) => testWorldAmbient('p.ashfox', new Map([[STD_AMBIENT_PATH, s]])).weather;
const pX = `${pD('p_dry', 'puddle_level = 0;')}\n${pD('p_high', 'puddle_level = 0.8;')}\n${pD('p_omit', '')}\n}`;
const pS = pA(STD_AMBIENT_SOURCE.replace(/}\s*$/, pX));
const pK = STD_AMBIENT_SOURCE.replace('splash;', 'splash; puddle_level = 0.321111111111111;');
const pR = (i: string, m = pS) =>
  (m.get(i)!.profile as { response?: { puddleLevel?: number } }).response;
assert.deepEqual([pR('p_dry')?.puddleLevel, pR('p_high')?.puddleLevel], [0, 0.8]);
assert.equal('puddleLevel' in pR('p_omit')!, false);
assert.equal(pR('rain', pA(pK))?.puddleLevel, 0.321111111111111);
const pW =
  'ashfox 1\nworld p { terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } } region c { landform = continent; at = (0, 0); radius = 28; elevation = 8; climate = temperate; blend = 6; } }';
const pB = compileWorldBundlePayload('p', pW, false);

registerTest(
  (async () => {
    await runBrowserModule<void, unknown>(
      `import * as THREE from 'three'; import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'; import { MeshoptDecoder } from 'meshoptimizer'; import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
      ${THREE_TEST_PRELUDE}
      export async function run(p: { manifest: Record<string, unknown>; horizonB64: string; ps: unknown[] }) {
        await MeshoptDecoder.ready;
        const url = b64Blob(p.horizonB64), renderer = new THREE.WebGLRenderer({ antialias: false }), cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200), loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
        const manifest = { ...p.manifest, horizonFile: url, chunks: [], worldState: { ...(p.manifest.worldState as object), weatherPresets: p.ps } } as never;
        const seqs: [string, number, number][][] = [[['p_dry', 120, 0]], [['p_omit', 120, 0.6389423960552447]], [['rain', 240, 0.8210591040563714]], [['p_high', 120, 0.6917317734107099], ['p_dry', 60, 0.5387212468076324], ['p_omit', 60, 0.7354740766665852]]];
        try {
          await Promise.all(seqs.map(async (seq) => {
            const rt = createAshfoxRuntime({ scene: new THREE.Scene(), loader, renderer }), w = await rt.loadWorld('p', { manifest, enableAtmosphere: true, streamSidecars: false });
            for (const [id, dt, exp] of seq) { w.setWeather(id); w.update(dt, cam); const v = w.atmosphere!.getWetnessUniforms().uAshfoxPuddleCoverage.value; ok(exp === 0 ? v === 0 : Math.abs(v - exp) < 1e-12, id + ' ' + v); }
            w.dispose(); rt.dispose();
          }));
          eq(renderer.getContext().getError(), 0, 'glErr');
        } finally { URL.revokeObjectURL(url); renderer.dispose(); renderer.forceContextLoss(); }
      }`,
      { ...pB, ps: [...pS.values()].map((r) => r.profile) },
    );
    const scene = new THREE.Scene();
    const atmo = createAshfoxWorldAtmosphere(scene);
    const grid = {
      minX: -32,
      minZ: -32,
      cellSize: 4,
      cols: 16,
      rows: 16,
      maxWaterY: new Float32Array(256).fill(-Infinity),
      wetMask: new Uint8Array(256),
      skirtY: -Infinity,
    };
    grid.wetMask[10 * 16 + 10] = 1;
    grid.maxWaterY[10 * 16 + 10] = 18.0;
    atmo.setShoreGrid(grid);
    const wu = atmo.getWetnessUniforms();
    const data = wu.uAshfoxShoreMap.value.image.data as Uint8Array;
    const bounds = wu.uAshfoxShoreBounds.value;
    const range = wu.uAshfoxShoreRange.value;
    const sampleShore = (wx: number, wy: number, wz: number, skyExp: number): string => {
      const gx = Math.min(
        grid.cols - 1,
        Math.max(0, Math.floor((wx - bounds.x) * bounds.z * grid.cols)),
      );
      const gz = Math.min(
        grid.rows - 1,
        Math.max(0, Math.floor((wz - bounds.y) * bounds.w * grid.rows)),
      );
      const o = (gz * grid.cols + gx) * 4;
      const localY = range.x + ((data[o]! * 256 + data[o + 1]!) / 65535) * range.y;
      return `ashfoxWetShoreMask(${gf(wy)}, ${gf(localY)}, ${gf(data[o + 2]! / 255)}, 1.0, ${gf(skyExp)}, 0.02)`;
    };
    atmo.dispose();

    const helper = `
vec4 evalPbrSurface(float skyExp, float wetLevel, float puddleCov, float rainInt, float ripTime) {
  vec3 albedo = vec3(0.6); float rough = 0.85; vec3 n = normalize(vec3(0.15, 0.98, 0.12));
  float wetMask = ashfoxWetSkyMask(skyExp, wetLevel, 0.02);
  float puddleMask = ashfoxWetPuddleMask(wetMask, puddleCov, 0.92, n.y);
  ashfoxApplyWetnessPbr(albedo, rough, n, wetMask, puddleMask, 0.8, vec4(0.42, 0.65, 0.08, 0.7));
  if (puddleMask > 0.001 && rainInt > 0.001) {
    n = normalize(mix(n, ashfoxWetRippleNormal(vec2(3.2, 4.7), ripTime, rainInt, vec2(9.0, 1.6)), min(0.55, puddleMask * 0.55)));
  }
  return vec4(albedo.r, rough, n.x, n.y);
}`;
    const v185 = path.resolve(
      __dirname,
      '../../../../packages/library/sdk/three/adapters/v185/shaders',
    );
    const aerialSrc = fs.readFileSync(path.join(v185, 'worldAerial.glsl'), 'utf8');
    const postSrc = fs.readFileSync(path.join(v185, 'post.glsl'), 'utf8');
    const filmGlsl = fs.readFileSync(path.join(v185, 'surfaceFilm.glsl'), 'utf8');
    assert.ok(
      !/gbufNoise|gbufHash/.test(postSrc) &&
        !aerialSrc.split('// @section wetness_body')[1]!.includes('ashfoxWetPuddleMask(') &&
        aerialSrc.includes('ashfoxWetPoolNormal(') &&
        postSrc.includes('ashfoxWetPoolNormal(') &&
        !fs
          .readFileSync(path.join(v185, 'worldWater.frag.glsl'), 'utf8')
          .includes('rainImpactRingGrad'),
    );
    const dirVisFn = fs
      .readFileSync(path.join(v185, 'atlasPom.glsl'), 'utf8')
      .match(/float ashfoxPomDirectionalVis[\s\S]*?\n#endif\n#endif/)![0]
      .replace(/\n#endif\n#endif$/, '');
    const pomStub = `const float uAshfoxSunElevation = 1.0;\n#define ASHFOX_POM_SHADOW_STEPS 6\nfloat ashfoxPomFetch(vec2 uv, float l) { return (uv.x > 0.4 && uv.x < 0.6) ? 0.15 : 0.95; }`;
    const wfAt = (x: number, y: number, z: number) =>
      `ashfoxEvalWeatherField(vec3(${gf(x)}, ${gf(y)}, ${gf(z)}), vec3(0.0, 1.0, 0.0), 0.5, 0.2, true, vec2(24.0, 96.0))`;
    const pf = (
      hb: number,
      bp: number,
      aff: number,
      por: number,
      rw: number,
      pc: number,
      up: number,
      h: number,
      pw = 0.8,
    ) =>
      `ashfoxSurfacePoolFilm(${gf(hb)}, ${gf(bp)}, ${gf(aff)}, ${gf(por)}, ${gf(rw)}, ${gf(pc)}, ${gf(up)}, ${gf(h)}, ${gf(pw)})`;
    const bindProbes = [
      `vec4(${sampleShore(13.5, 18.1, 10, 1.0)}, ${sampleShore(-20, 18.1, -20, 1.0)}, ${sampleShore(-20, 2.1, -20, 1.0)}, ${sampleShore(13.5, 18.1, 10, 0.0)})`,
      `evalPbrSurface(1.0, 0.0, 0.0, 0.0, 0.0)`,
      `evalPbrSurface(0.0, 0.95, 0.85, 0.9, 1.5)`,
      `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 0.5)`,
      `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 2.2)`,
      `vec4(ashfoxBankCapillaryMask(0.15, 0.0, 1.0, 0.0, 0.65), ashfoxBankCapillaryMask(0.30, 0.0, 1.0, 0.0, 0.65), ashfoxBankCapillaryMask(0.80, 0.0, 1.0, 0.0, 0.65), ashfoxBankCapillaryMask(0.32, 0.0, 1.0, 0.0, 0.08))`,
      `vec4(ashfoxPorousWetAlbedo(vec3(0.5, 0.16, 0.12), 0.95, 0.65, 0.8), ashfoxPorousWetAlbedo(vec3(0.5, 0.16, 0.12), 0.95, 0.08, 0.8).r)`,
      `vec4(ashfoxPomDirectionalVis(0.0, 1.0, 0.4), ashfoxPomDirectionalVis(1.0, 1.0, 0.4), ashfoxPomDirectionalVis(1.0, 1.0, -0.2), ashfoxPomDirectionalVis(1.0, 0.0, 0.4))`,
      `vec4(ashfoxPomSun(vec3(0.58, 0.5, 0.85), vec2(0.58, 0.5), normalize(vec3(0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)), ashfoxPomSun(vec3(0.58, 0.5, 0.85), vec2(0.58, 0.5), normalize(vec3(-0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)), ashfoxPomSun(vec3(0.42, 0.5, 0.85), vec2(0.42, 0.5), normalize(vec3(0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)), ashfoxPomSun(vec3(0.42, 0.5, 0.85), vec2(0.42, 0.5), normalize(vec3(-0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)))`,
      `vec4(${pf(1, 1, 0, 0.2, 1, 1, 1, 0)}, ${pf(1, 1, 1, 0.2, 1, 1, 0, 0)}, ${pf(0, 1, 1, 0.2, 1, 1, 1, 0)}, ${pf(1, 1, 1, 0.2, 0, 1, 1, 0)})`,
      `vec4(${pf(1, 1, 1, 0.2, 1, 1, 1, 0.05)}, ${pf(1, 1, 1, 0.2, 1, 1, 1, 0.95)}, ashfoxWetSurfaceRoughness(0.9, 1.0, 0.0, 0.0, 0.25, 0.5, 0.65, 0.12), ashfoxWetSurfaceRoughness(0.9, 1.0, 0.0, 1.0, 0.25, 0.05, 0.65, 0.12))`,
      `vec4(abs(${wfAt(31.999, 0, 4)}.signal - ${wfAt(32.001, 0, 4)}.signal), abs(${wfAt(-0.001, 0, 0)}.signal - ${wfAt(0.001, 0, 0)}.signal), ${wfAt(4, 0, 4)}.poolWeight, ${wfAt(80, 0, 40)}.poolWeight)`,
    ];
    const [bindRows] = await runWebgl2Probes([
      {
        label: 'wet-bind',
        glsl: `${emitGlslCore('noise', 'surface', 'terrainPom', 'wetness')}\n${filmGlsl}\n${pomStub}\n${dirVisFn}\n${helper}`,
        main: probeSwitch(bindProbes),
        count: bindProbes.length,
      },
    ]);
    const [shore, dryBase, sheltered, wetT0, wetT1, cap, alb, vis, rev, elig, poolR, seam] =
      bindRows!;
    assert.ok(shore![0] > 0.5 && shore![1] === 0 && shore![2] === 0 && shore![3] === 0);
    assert.deepEqual([...sheltered!], [...dryBase!]);
    assert.ok(wetT0![0] < dryBase![0] && wetT0![1] < 0.15 && wetT0![2] !== wetT1![2]);
    assert.ok(
      cap![0] > 0.7 && cap![1] > 0.1 && cap![1] < cap![0] && cap![2] === 0 && cap![3] === 0,
    );
    assert.ok(
      alb![0] < 0.25 &&
        alb![1] < 0.16 &&
        alb![2] > 0.005 &&
        alb![2] < 0.12 &&
        alb![0] < alb![3] &&
        alb![0] / alb![2] > 0.5 / 0.12,
    );
    assert.ok(vis![0] === 1 && vis![1] < 0.15 && vis![2] === 1 && vis![3] === 1);
    assert.ok(rev![0] < 0.15 && rev![1] > 0.5 && rev![2] > 0.5 && rev![3] < 0.15);
    assert.deepEqual([...elig!], [0, 0, 0, 0], `ineligible pool=${elig}`);
    assert.ok(
      poolR![0] > 0.7 &&
        poolR![1] === 0 &&
        poolR![2] > poolR![3] + 0.1 &&
        Math.abs(poolR![3] - 0.12) < 1e-4,
      `poolR=${poolR}`,
    );
    assert.ok(
      seam![0] < 1e-3 && seam![1] < 1e-3 && seam![2] >= 0.45 && seam![3] >= 0.45,
      `seam=${seam}`,
    );
    // 3. W2-B isotropic sand DFT spectrum (0/45/90/135 deg), Nyquist limit & diffuse calibration.
    const isoPeak = (fn: (u: number, v: number) => number): number => {
      const n = 32;
      const h = Float64Array.from({ length: n * n }, (_, i) =>
        fn(((i % n) + 0.5) / n, (Math.floor(i / n) + 0.5) / n),
      );
      const mean = h.reduce((a, b) => a + b, 0) / h.length;
      const e = [0, 45, 90, 135].map((deg) => {
        const rad = (deg * Math.PI) / 180;
        let sum = 0;
        for (let f = 2; f <= 10; f++) {
          const [kx, ky] = [Math.round(Math.cos(rad) * f), Math.round(Math.sin(rad) * f)];
          let [re, im] = [0, 0];
          for (let i = 0; i < n * n; i++) {
            const a = (-2 * Math.PI * (kx * (i % n) + ky * Math.floor(i / n))) / n;
            re += (h[i]! - mean) * Math.cos(a);
            im += (h[i]! - mean) * Math.sin(a);
          }
          sum += re * re + im * im;
        }
        return sum;
      });
      return Math.max(...e) / (e.reduce((a, b) => a + b, 0) / e.length);
    };
    const sandCtx = {
      colors: [
        [0.46, 0.35, 0.16],
        [0.58, 0.44, 0.23],
        [0.7, 0.54, 0.29],
      ] as const,
      seed: 13,
      size: 128,
      quantizeSteps: 0,
      noiseScale: 1,
    };
    assert.ok(isoPeak((u, v) => sampleSandRipples(u, v, 5, sandCtx).height) < 1.8);
    assert.ok(
      isoPeak(
        surfaceKernels.ripples(
          { scale: 5, octaves: 3, phase: 0, pattern: 'vertical', joint_depth: 0 },
          13,
          0.05,
        ),
      ) < 1.8,
    );
    assert.ok(nyquistFreq(108, 128) <= 49);
    assert.equal(
      calibrateDiffuse(
        [0.95, 0.95, 0.95],
        [
          [0.55, 0.55, 0.55],
          [0.95, 0.95, 0.95],
        ],
      )[0],
      0.95,
    );
    assert.ok(rgbLuma(calibrateDiffuse([0.002, 0.002, 0.004], sandCtx.colors)) >= 0.017);
    assert.ok(
      rgbLuma(
        calibrateDiffuse(
          [0.92, 0.94, 0.99],
          [
            [0.6, 0.65, 0.72],
            [0.82, 0.88, 0.98],
          ],
        ),
      ) <= 0.83,
    );
    console.log('sdkwetness: physics, _SKY_EDGE & real WebGL2 wetness/shore verified');
  })(),
);
