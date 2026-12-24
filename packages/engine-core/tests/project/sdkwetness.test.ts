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
import {
  createAshfoxWorldAtmosphere,
  createEmptyElevationGrid,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { resolveLook } from '../../src/compiler/look/resolve';
import { presetSchemas } from '../../src/project/world/presetSchema';
import { environment } from '../../src/compiler/world/weather';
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
import { testWorldAmbient } from '../support/look';
import { registerTest } from '../support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';
import { STD_AMBIENT_PATH, STD_AMBIENT_SOURCE } from '../support/worldparticles';

// 1. WetnessController physics and the wetness a look and a weather preset state.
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

  // N3: omission, explicit zero, bounds/wire diagnostics, round-trip & native emitters.
  const ex = presetSchemas.look_preset.example;
  const base = ex.replace(/^\s*grade_(sat|shadow|highlight|contrast)\w* = .*;\n/gm, '');
  const p = { offset: 0, line: 1, column: 1 };
  const ref = {
    preset: { kind: 'design' as const, alias: 'ex', path: './ex.ashfox', design: 'Example' },
    span: { start: p, end: p },
  };
  const ld = (s: string) =>
    resolveLook(ref, 'w', (f) => (f.endsWith('ex.ashfox') ? s : undefined)).look;
  const zeroed = ex.replace(/(grade_(?:saturation|\w+_fade)) = [\d.]+;/g, '$1 = 0;');
  const [om, zr] = [ld(base), ld(zeroed)];
  const at = atmosphereFromLook(zr);
  lookWire.checkWorldAtmosphere(at);
  const zG = { saturation: 0, shadowFade: 0, highlightFade: 0, contrast: 1 };
  const oG = { ...DEFAULT_POST_FILM_GRADE };
  assert.deepEqual([om.grade, zr.grade, lookWire.readResolvedLook(zr).grade], [oG, zG, zG]);
  assert.equal(lookWire.readResolvedLook({ ...om, grade: {} }).grade.saturation, undefined);
  for (const kv of 'grade_saturation=2.5,grade_shadow_fade=-0.1,grade_highlight_fade=1.2,wet_roughness_floor=0.12,grade_warm=#ffffff,grade_cool=#ffffff'.split(
    ',',
  )) {
    const [k, v] = kv.split('=') as [string, string];
    assert.throws(
      () => ld(base.replace('block_light =', `${k} = ${v}; block_light =`)),
      new RegExp(k),
    );
  }
  const badG = (g: object, k: string) =>
    [
      [() => lookWire.readResolvedLook({ ...om, grade: { ...oG, ...g } }), k],
      [() => lookWire.checkWorldAtmosphere({ ...at, grade: { ...at.grade, ...g } }), k],
    ] as const;
  for (const [fn, k] of [
    badG({ saturation: 2.1 }, 'saturation')[0],
    ...badG({ warmRgb: [255, 255, 255] }, 'warmRgb'),
    ...badG({ coolRgb: [255, 255, 255] }, 'coolRgb'),
    badG({ wetRoughnessFloor: 0.12 }, 'wetRoughnessFloor')[1],
  ])
    assert.throws(fn, new RegExp(k));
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
registerTest(
  (async () => {
    await runBrowserModule<void, unknown>(
      `import * as THREE from 'three'; import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
      ${THREE_TEST_PRELUDE}
      ${REGIONAL_PAGE}
      export async function run(p: { fixture: any; ps: unknown[] }) {
        const { fetchFn, transcoder } = await regionalPage(p.fixture);
        const renderer = new THREE.WebGLRenderer({ antialias: false }), cam = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
        cam.position.set(48, 30, 60); cam.lookAt(0, 10, 0);
        const seqs: [string, number, number][][] = [[['p_dry', 120, 0]], [['p_omit', 120, 0.6389423960552447]], [['rain', 240, 0.8210591040563714]], [['p_high', 120, 0.6917317734107099], ['p_dry', 60, 0.5387212468076324], ['p_omit', 60, 0.7354740766665852]]];
        try {
          const rt = createAshfoxRuntime({ scene: new THREE.Scene(), renderer, fetchFn });
          const w = await rt.loadWorld('current.json', { camera: cam, transcoder });
          await w.streamAround(cam);
          // The ground bakes its sky access per vertex, under roofs as under the open sky.
          const access = new Set<number>();
          w.root.traverse((o) => {
            const at = (o as THREE.Mesh).geometry?.getAttribute('_sky_edge');
            for (let i = 0; at && i < at.count; i += 1) access.add(Math.round(at.getY(i) * 255));
          });
          ok(access.has(0) && access.has(255), 'baked sky access ' + [...access].slice(0, 8));
          // A point under a roof is sheltered, one above it is not.
          const roof = new THREE.Box3();
          w.root.updateMatrixWorld(true);
          w.root.getObjectByName('kit.hall')!.traverse((o) => {
            const mesh = o as THREE.InstancedMesh, at = new THREE.Matrix4();
            if (!mesh.isInstancedMesh || !mesh.count) return;
            mesh.geometry.computeBoundingBox();
            mesh.getMatrixAt(0, at);
            roof.union(mesh.geometry.boundingBox!.clone().applyMatrix4(at.premultiply(mesh.matrixWorld)));
          });
          const mid = roof.getCenter(new THREE.Vector3());
          eq(w.queryWetExposureAt(mid.x, roof.max.y - 2, mid.z), 0, 'under the roof');
          eq(w.queryWetExposureAt(mid.x, roof.max.y + 1, mid.z), 1, 'above the roof');
          const meta = w.root.userData.worldMeta;
          meta.worldState = { ...meta.worldState, weatherPresets: p.ps };
          for (const seq of seqs) {
            w.setWetness({ rainIntensity: 0, surfaceWetness: 0, puddleCoverage: 0 });
            for (const [id, dt, exp] of seq) { w.setWeather(id); w.update(dt, cam); const v = w.atmosphere!.getWetnessUniforms().uAshfoxPuddleCoverage.value; ok(exp === 0 ? v === 0 : Math.abs(v - exp) < 1e-12, id + ' ' + v); }
          }
          w.dispose(); rt.dispose();
          eq(renderer.getContext().getError(), 0, 'glErr');
        } finally { renderer.dispose(); renderer.forceContextLoss(); }
      }`,
      { fixture: await regionalFixture(), ps: [...pS.values()].map((r) => r.profile) },
    );
    const scene = new THREE.Scene();
    const atmo = createAshfoxWorldAtmosphere(scene);
    const grid = createEmptyElevationGrid(-32, -32, 32, 32);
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
        glsl: `${emitGlslCore('noise', 'surface', 'terrainCrevice', 'terrainPom', 'wetness')}\n${filmGlsl}\n${pomStub}\n${dirVisFn}\n${helper}`,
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
    console.log('sdkwetness: physics and real WebGL2 wetness/shore of a regional world verified');
  })(),
);
