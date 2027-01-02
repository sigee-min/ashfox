import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_TUNING,
  WetnessController,
  weatherRainTarget,
} from '../../../library/sdk/spec';
import { DEFAULT_POST_FILM_GRADE } from '../../../library/sdk/spec/post';
import * as lookWire from '../../../library/sdk/spec/lookWire';
import { resolveLook } from '../../../engine-core/src/compiler/look/resolve';
import { presetSchemas } from '../../../engine-core/src/project/world/presetSchema';
import { environment } from '../../../engine-core/src/compiler/world/weather';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../../../engine-core/tests/support/chromeHarness';
import { presetLook, testWorldAmbient } from '../../../engine-core/tests/support/look';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';
import {
  STD_AMBIENT_PATH,
  STD_AMBIENT_SOURCE,
} from '../../../engine-core/tests/support/worldparticles';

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

  for (const rippleRate of [2.5, 0]) {
    ctrl.setWetness({ rippleRate });
    ctrl.setWetness({ rainIntensity: 1 });
    assert.deepEqual([ctrl.update(1).rippleRate, ctrl.getRippleRate()], [rippleRate, rippleRate]);
    for (const precipKind of ['rain', 'none'] as const) {
      ctrl.applyProfile({ precipKind, response: { wetness: 1, rippleRate } });
      assert.equal(ctrl.getRippleRate(), rippleRate);
      ctrl.applyProfile({ precipKind });
      assert.equal(ctrl.getState().rippleRate, undefined);
      assert.equal(ctrl.getRippleRate(), precipKind === 'rain' ? WETNESS_TUNING.rippleSpeed : 0);
    }
  }

  for (const [rain, wetness] of [
    [1, 0],
    [0, 1],
  ] as const) {
    const weather = new WetnessController();
    weather.applyProfile({ precipKind: 'rain', response: { rain, wetness, rippleRate: 2 } });
    const state = weather.update(240);
    assert.equal(state.rainIntensity, rain);
    assert.equal(state.surfaceWetness > 0.95, wetness === 1);
    assert.equal(state.puddleCoverage > 0.5, wetness === 1);
    assert.equal(weather.getRippleTime(), 240 * rain);
  }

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
  const photometry = presetLook('sunlit_voxel').timeline.map((k) => k.photometry);
  assert.deepEqual(
    photometry.map((p) => [p.sunLux, p.moonLux, p.skyCdM2, p.ev100]),
    [
      [1800, 0, 180, 9],
      [100000, 0, 5500, 13.5],
      [38300, 0, 2504, 13],
      [0, 0.25, 0.006, -2],
    ],
  );
  assert.throws(() => ld(base.replace('sun_lux = 1', 'sun_lux = -1')), /expected number/);
  assert.throws(() => ld(base.replace('min_ev100 = 1', 'min_ev100 = 2')), /ev100/);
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
  for (const [g, k] of [
    [{ saturation: 2.1 }, 'saturation'],
    [{ warmRgb: [255, 255, 255] }, 'warmRgb'],
    [{ coolRgb: [255, 255, 255] }, 'coolRgb'],
  ] as const)
    assert.throws(
      () => lookWire.readResolvedLook({ ...om, grade: { ...oG, ...g } }),
      new RegExp(k),
    );
}

// 2. Real Chrome WebGL2 execution of wetness, shore-wetness & PBR ripple kernels + puddle targets.
const pD = (i: string, x: string, fog = 1) =>
  `export design ${i} : weather_preset { label = ${i}; climates = [temperate]; fog = ${fog}; wind = 1; cloud = 1; precipitation = rain; intensity = 1; wetness = 1; ripple_rate = 1; ${x} }`;
const pA = (s: string) => testWorldAmbient('p.ashfox', new Map([[STD_AMBIENT_PATH, s]])).weather;
const pX = `${pD('p_dry', 'puddle_level = 0;', 0)}\n${pD('p_high', 'puddle_level = 0.8;')}\n${pD('p_omit', '')}\n}`;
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
      import { createRegionalShore } from './packages/library/sdk/three/core/regionalShore';
      import { threeAdapter } from './packages/library/sdk/three/core/adapter';
      ${THREE_TEST_PRELUDE}
      ${REGIONAL_PAGE}
      export async function run(p: { fixture: any; ps: unknown[] }) {
        const { fetchFn, transcoder } = await regionalPage(p.fixture);
        const renderer = new THREE.WebGLRenderer({ antialias: false }), cam = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
        cam.position.set(48, 30, 60); cam.lookAt(0, 10, 0);
        const seqs: [string, number, number][][] = [[['p_dry', 120, 0]], [['p_omit', 120, 0.6389423960552447]], [['rain', 240, 0.8210591040563714]], [['p_high', 120, 0.6917317734107099], ['p_dry', 60, 0.5387212468076324], ['p_omit', 60, 0.7354740766665852]]];
        try {
          const scene = new THREE.Scene(), rt = createAshfoxRuntime({ scene, renderer, fetchFn });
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
          const { pose, design: {bounds: {min,max}} } = (await publishedHalls(fetchFn)).halls[0];
          const {x,z} = new THREE.Vector3(...min).lerp(new THREE.Vector3(...max), 0.5).applyMatrix4(pose);
          const roof = w.pickBlock([x, 32, z], [0, -30, 0])!.cell[1];
          eq(w.queryWetExposureAt(x, roof - 1, z), 0, 'under the roof');
          eq(w.queryWetExposureAt(x, roof + 1, z), 1, 'above the roof');
          const y = Math.ceil(w.heightAt(48.5, 60.5)!) + 3;
          const cover = { cell: [48, y, 60], blockId: w.blockId('terrain.GrassTopSurface'), facing: 0, state: 0 };
          const dry = w.save();
          for (const open of [false, true]) {
            const change = open ? w.restore(w.revision, dry) : w.applyEdits(w.revision, [cover]);
            ok(change.revision, 'committed roof');
            eq(w.queryWetExposureAt(48.5, y - 1, 60.5), Number(open), 'rain below edited roof');
            eq(w.queryWetExposureAt(48.5, y + 1, 60.5), 1, 'open above edited roof');
            eq(w.queryWetExposureAt(49.5, y - 1, 60.5), 1, 'adjacent shaft');
          }
          const meta = w.root.userData.worldMeta;
          meta.worldState = { ...meta.worldState, weatherPresets: p.ps };
          w.setWeather('p_dry'); eq(scene.fog!.density, 0, 'zero fog');
          for (const seq of seqs) {
            w.setWetness({ rainIntensity: 0, surfaceWetness: 0, puddleCoverage: 0 });
            for (const [id, dt, exp] of seq) { w.setWeather(id); w.update(dt, cam); const v = w.atmosphere!.getWetnessUniforms().uAshfoxPuddleCoverage.value; ok(exp === 0 ? v === 0 : Math.abs(v - exp) < 1e-12, id + ' ' + v); }
          }
          const atm = w.atmosphere!, uniforms = atm.getWetnessUniforms(), clock = {value:0};
          atm.setWetness({surfaceWetness:0.5});
          const banks = createRegionalShore(1,4,[{waveLengthM:4,waveAmplitudeM:0.1},{waveLengthM:0,waveAmplitudeM:0}],clock);
          const tiles = new Map();
          for (const [x,y,slot,level] of [[-1,2,0,0],[0,5,1,1]]) {
            const g = new THREE.PlaneGeometry(1,1).rotateX(-Math.PI/2).translate(x+0.5,y,0.5);
            g.setAttribute('uv1',new THREE.Float32BufferAttribute(Array(4).fill([0,slot/255]).flat(),2));
            tiles.set(new THREE.Mesh(g),{x,z:0,level});
          }
          const {surfaceFilm,weatherPars} = threeAdapter().shaders.aerial;
          const target = new THREE.WebGLRenderTarget(1,1), pixel = new Uint8Array(4);
          const probe = new THREE.Mesh(new THREE.PlaneGeometry(2,2),new THREE.ShaderMaterial({uniforms,
            vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
            fragmentShader:surfaceFilm+weatherPars+'void main(){gl_FragColor=vec4(ashfoxShoreContact(vec3(-0.5,2.1,0.5)),ashfoxShoreContact(vec3(0.5,5.,0.5)),ashfoxShoreContact(vec3(-3.,2.1,0.5)),uAshfoxSurfaceWetness);}'
          }));
          for (const water of [new Map(),tiles,new Map()]) {
            banks.sync(water); atm.setShoreMap(banks.map); renderer.setRenderTarget(target); renderer.render(probe,cam);
            renderer.readRenderTargetPixels(target,0,0,1,1,pixel);
            ok((water.size ? pixel[0]>220 && pixel[1]===255 : !pixel[0] && !pixel[1]) && !pixel[2] && Math.abs(pixel[3]-128)<=1,'shore and rain '+pixel);
          }
          renderer.setRenderTarget(null); target.dispose(); banks.dispose();
          w.dispose(); rt.dispose();
          eq(renderer.getContext().getError(), 0, 'glErr');
        } finally { renderer.dispose(); renderer.forceContextLoss(); }
      }`,
      { fixture: await regionalFixture(), ps: [...pS.values()].map((r) => r.profile) },
    );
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
    const v185 = path.resolve(__dirname, '../../../library/sdk/three/adapters/v185/shaders');
    const filmGlsl = fs.readFileSync(path.join(v185, 'surfaceFilm.glsl'), 'utf8');
    const dirVisFn = fs
      .readFileSync(path.join(v185, 'atlasPom.glsl'), 'utf8')
      .match(/float ashfoxPomDirectionalVis[\s\S]*?\n#endif\n#endif/)![0]
      .replace(/\n#endif\n#endif$/, '');
    const pomStub = `const float uAshfoxSunElevation = 1.0;\n#define ASHFOX_POM_SHADOW_STEPS 6\nfloat ashfoxPomFetch(vec2 uv, float l) { return (uv.x > 0.4 && uv.x < 0.6) ? 0.15 : 0.95; }`;
    const wfAt = (x: number, y: number, z: number) =>
      `ashfoxEvalWeatherField(vec3(${gf(x)}, ${gf(y)}, ${gf(z)}), vec3(0.0, 1.0, 0.0), 0.5, 0.2, true, vec2(24.0, 96.0))`;
    const pf = (basin: number, wet: number, level: number, up: number) =>
      `ashfoxSurfacePoolFilm(vec2(0.0), ${gf(basin)}, 0.2, ${gf(wet)}, ${gf(level)}, ${gf(up)}, vec2(0.0))`;
    const bindProbes = [
      `vec4(ashfoxWetBand(-0.001,1.0),ashfoxWetBand(0.0,1.0),ashfoxWetBand(1.2,1.0),ashfoxWetBand(1.201,1.0))`,
      `evalPbrSurface(1.0, 0.0, 0.0, 0.0, 0.0)`,
      `evalPbrSurface(0.0, 0.95, 0.85, 0.9, 1.5)`,
      `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 0.5)`,
      `evalPbrSurface(1.0, 0.95, 0.85, 0.9, 2.2)`,
      `vec4(ashfoxWetBand(0.6,1.0),ashfoxWetFilmAlbedo(vec3(1.),0.,1.,1.).r,ashfoxWetFilmAlbedo(vec3(1.),1.,1.,1.).r,ashfoxWetSurfaceRoughness(0.8,0.,1.,0.,0.5,1.,0.65,0.12))`,
      `vec4(ashfoxPorousWetAlbedo(vec3(0.5, 0.16, 0.12), 0.95, 0.65, 0.8), ashfoxPorousWetAlbedo(vec3(0.5, 0.16, 0.12), 0.95, 0.08, 0.8).r)`,
      `vec4(ashfoxPomDirectionalVis(0.0, 1.0, 0.4), ashfoxPomDirectionalVis(1.0, 1.0, 0.4), ashfoxPomDirectionalVis(1.0, 1.0, -0.2), ashfoxPomDirectionalVis(1.0, 0.0, 0.4))`,
      `vec4(ashfoxPomSun(vec3(0.58, 0.5, 0.85), vec2(0.58, 0.5), normalize(vec3(0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)), ashfoxPomSun(vec3(0.58, 0.5, 0.85), vec2(0.58, 0.5), normalize(vec3(-0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)), ashfoxPomSun(vec3(0.42, 0.5, 0.85), vec2(0.42, 0.5), normalize(vec3(0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)), ashfoxPomSun(vec3(0.42, 0.5, 0.85), vec2(0.42, 0.5), normalize(vec3(-0.7, 0.0, 0.7)), 0.0, 0.045, 1.0, vec4(0.0, 0.0, 1.0, 1.0)))`,
      `vec4(${pf(1, 1, 0, 1)}, ${pf(1, 1, 1, 0)}, ${pf(0, 1, 1, 1)}, ${pf(1, 0, 1, 1)})`,
      `vec4(${pf(1, 1, 0.4, 1)}, ${pf(0.3, 1, 0.4, 1)}, ashfoxWetSurfaceRoughness(0.9, 1.0, 0.0, 0.0, 0.25, 0.5, 0.65, 0.12), ashfoxWetSurfaceRoughness(0.9, 1.0, 0.0, 1.0, 0.25, 0.05, 0.65, 0.12))`,
      `vec4(abs(${wfAt(31.999, 0, 4)}.signal - ${wfAt(32.001, 0, 4)}.signal), abs(${wfAt(-0.001, 0, 0)}.signal - ${wfAt(0.001, 0, 0)}.signal), ashfoxRainAbsorption(1.0, 0.0, 0.0), ashfoxRainAbsorption(1.0, 0.0, 0.75))`,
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
    assert.deepEqual([...shore!], [0, 1, 0, 0]);
    assert.deepEqual([...sheltered!], [...dryBase!]);
    assert.ok(wetT0![0] < dryBase![0] && wetT0![1] < 0.15 && wetT0![2] !== wetT1![2]);
    assert.ok(
      Math.abs(cap![0] - 0.5) < 1e-5 &&
        Math.abs(cap![1] - 0.7) < 1e-5 &&
        cap![1] === cap![2] &&
        cap![3] >= 0.089 &&
        cap![3] < 0.8,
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
      seam![0] < 1e-3 && seam![1] < 1e-3 && seam![2] === 0 && seam![3] === 0.75,
      `seam=${seam}`,
    );
    console.log('sdkwetness: physics and real WebGL2 wetness/shore of a regional world verified');
  })(),
);
