import assert from 'node:assert/strict';
import { SKY_SAMPLES } from '../../../library/sdk/three/core/worldAtmo';
import { solarHorizonVisibility } from '../../../library/sdk/three/core/worldAtmoMath';
import { WORLD_SKY_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
import { gf, probeSwitch, runBrowserModule, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const run = async (): Promise<void> => {
  const banned = ['nightRim', 'stormLit', 'cloudDay', '1.26, 1.28, 1.32', 'sunDir.y > 0.04'];
  for (const s of banned) assert.equal(WORLD_SKY_FRAGMENT_GLSL.includes(s), false, s);
  const start = WORLD_SKY_FRAGMENT_GLSL.indexOf('// @ashfox:generated-start noise');
  const skyGlsl = WORLD_SKY_FRAGMENT_GLSL.slice(
    start,
    WORLD_SKY_FRAGMENT_GLSL.indexOf('\nvoid main()'),
  );
  const el = (d: number) => Math.sin((d * Math.PI) / 180);
  const tr = (h: number, d: number) =>
    `vec4(ashfoxSolarDirectTrans(${gf(h)},${gf(el(d))},0.36,3),ashfoxSolarDiskVis(${gf(h)},${gf(el(d))}))`;
  const v = (sy: number, cov: number, dn: number, c: string, sc: string, rho: number) =>
    `ashfoxEvalCloudTransport(32,4,vec3(0.0),normalize(vec3(0.0,0.35,0.9367)),normalize(vec3(0.0,${gf(sy)},${gf(Math.sqrt(1 - sy * sy))})),vec3(1.0,0.96,0.88),${c},${sc},${gf(cov)},${gf(dn)},1.2,220.0,0.0,vec2(0.9207,0.3902),7.5,0.36,${gf(rho)},0.01,0.0,3)`;
  const [dk, lo, hi, ns] = [
    'vec3(0.005,0.008,0.014)',
    'vec3(0.25,0.2,0.15)',
    'vec3(0.3,0.4,0.5)',
    'vec3(0.1,0.2,0.4)',
  ];
  const exprs = [
    ...[100, 220, 900, 2000].map((h) => tr(h, -1)),
    tr(220, -2),
    tr(2000, -2),
    tr(220, -3),
    tr(220, -16),
    tr(220, 3),
    tr(220, 0),
    v(0.039, 0.6, 1.4, lo, 'vec3(0.2,0.15,0.12)', 0.0024),
    v(0.041, 0.6, 1.4, lo, 'vec3(0.2,0.15,0.12)', 0.0024),
    v(el(-16), 0.95, 2.0, dk, dk, 0.0024),
    v(el(52), 0.6, 0.0, hi, hi, 0.0024),
    v(el(52), 0.9, 1.8, hi, ns, 0.0),
    v(el(52), 0.9, 1.8, hi, ns, 100.0),
    ...[0.2, 1.7, 3.9, 6.4].map((z) => `vec4(edgeRise(vec3(0.3,0.0,${gf(z)})),0.0,1.0)`),
  ];
  // The largest change of density between points 1/2000 noise units apart, and the cloud edges crossed.
  const edgeRise = `vec2 edgeRise(vec3 from_) {
    float worst = 0.0, edges = 0.0, prev = ashfoxSampleCloudDensity(from_, 0.5, 0.6, 1.0, 0.0, 1.0);
    for (int i = 1; i < 6000; i++) {
      float d = ashfoxSampleCloudDensity(from_ + vec3(float(i) * 0.0005, 0.0, 0.0), 0.5, 0.6, 1.0, 0.0, 1.0);
      worst = max(worst, abs(d - prev));
      if ((d > 0.0) != (prev > 0.0)) edges += 1.0;
      prev = d;
    }
    return vec2(worst, edges);
  }`;
  const [rows] = await runWebgl2Probes([
    {
      label: 'cloud-radiance-3435',
      glsl: `${skyGlsl}\n${edgeRise}`,
      main: probeSwitch(exprs),
      count: exprs.length,
    },
  ]);
  const [t1, t2, t9, t2k, m2L, m2H, m3, m16, p3, p0, cLo, cHi, nS, zD, a0, aF, ...rise] = rows!;
  // Every line crosses a cloud edge, and the density rises from zero there without a jump.
  assert.ok(
    rise.every((r) => r[0]! < 0.01 && r[1]! > 0),
    `edge rise ${rise.map((r) => `${r[0]}/${r[1]}`).join(' ')}`,
  );
  const lum = (c: readonly number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  assert.ok(t1![0]! < t2![0]! && t2![0]! < t9![0]! && t9![0]! < t2k![0]!, 'alt monotonic');
  assert.ok(p3![0]! > p0![0]! && p0![0]! > t2![0]! && t2![0]! > 0, 'twilight ramp');
  assert.ok(m2L![3] === 0 && m2H![3]! > 0.1 && m3![3] === 0 && m16![3] === 0, 'horizon cutoff');
  for (const [h, d, r] of [
    [220, -1, t2!],
    [2000, -2, m2H!],
    [220, 0, p0!],
  ] as const)
    assert.ok(Math.abs(solarHorizonVisibility(h, el(d)) - r[3]!) < 1e-4, `vis ${h}@${d}`);
  assert.ok(
    cLo!.every((x, i) => Math.abs(x - cHi![i]!) < 0.03),
    `0.04 jump ${cLo}/${cHi}`,
  );
  assert.ok(lum(nS!) < 0.05 && nS![3]! > 0.1, `night storm ${nS}`);
  assert.deepEqual([...zD!], [0, 0, 0, 0], 'zero density identity');
  assert.ok(Math.abs(a0![3]! - aF![3]!) < 1e-5 && aF![3]! > 0.2, 'alpha invariant');
  assert.ok(
    [0.1, 0.2, 0.4].every((k, i) => Math.abs(aF![i]! - k * aF![3]!) < 1e-4),
    'scatter',
  );
  const p = await runBrowserModule<{
    readonly maxDiff: number;
    readonly glErr: number;
    readonly blocks: number;
  }>(`
    import * as THREE from 'three';
    import { createAshfoxWorldAtmosphere } from './packages/library/sdk/three/adapters/v185';
    export async function run() {
      const r = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      r.setSize(32, 32, false);
      const gl = r.getContext(), s = new THREE.Scene(), rt = new THREE.Group();
      rt.userData.worldMeta = { size: 128, worldState: { defaultStage: 'golden_hour', timeStages: [{ stage: 'golden_hour', sunElevationDeg: 2, sunAzimuthDeg: 90, skyColor: '#3560a3', horizonColor: '#d8e2ec', fogColor: '#d8e2ec', fogDensity: 0.0024, ambientRgb: [0.8, 0.7, 0.6] }] } };
      s.add(rt);
      const cam = new THREE.PerspectiveCamera(56, 1, 0.25, 4000);
      cam.position.set(0, 10, 0); cam.lookAt(40, 22, 0);
      const a = createAshfoxWorldAtmosphere(s, r, { quality: 'high' });
      a.attach(rt, cam); a.setEnabled(true); a.updateStill(cam);
      const u = ((s.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
      const grab = () => { r.render(s, cam); const px = new Uint8Array(4096); gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
      const pL = grab(), m = (s.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial, full = m.fragmentShader;
      m.fragmentShader = m.fragmentShader
        .replace(/mat3 terms = mat3[^;]+;/, 'mat3 terms = ashfoxSkyTerms(h, uSunDir.y, uSunColor, uZenith, uHorizon, uMieHalo, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun});')
        .replace('ashfoxSkyTable(h, 3.0)', 'ashfoxSunDiscTerms(uSunDir, uMieHalo, ${SKY_SAMPLES.sun})')
        .replace('void main() {', 'uniform vec3 uZenith, uHorizon; uniform float uMieHalo; void main() {');
      m.needsUpdate = true;
      const pA = grab();
      let maxDiff = 0;
      for (let i = 0; i < pL.length; i += 4) for (let c = 0; c < 3; c++) maxDiff = Math.max(maxDiff, Math.abs(pL[i + c]! - pA[i + c]!));
      // The dome composites a quarter-size pass; against the same sky marched per pixel.
      r.setSize(128, 128, false); m.fragmentShader = full; m.needsUpdate = true;
      const each = new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, uniforms: m.uniforms, vertexShader: m.vertexShader, fragmentShader: full });
      const dome = s.getObjectByName('ashfoxWorldSky') as THREE.Mesh, big = () => { r.render(s, cam); const px = new Uint8Array(65536); gl.readPixels(0, 0, 128, 128, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
      const quarter = big(); dome.material = each; const marched = big(); dome.material = m; each.dispose();
      const off = Array.from({ length: 16384 }, (_, i) => Math.max(...[0, 1, 2].map((c) => Math.abs(quarter[i * 4 + c]! - marched[i * 4 + c]!)))).sort((x, y) => x - y);
      const glErr = gl.getError(); a.dispose(); r.dispose(); r.forceContextLoss();
      return { maxDiff, glErr, blocks: off[16220]! };
    }
  `);
  assert.ok(p.glErr === 0 && p.maxDiff <= 1, `table/per-pixel ${p.maxDiff} err=${p.glErr}`);
  // 99 of 100 pixels: the choice of blocks reads as the per-pixel march (13 codes off without it).
  assert.ok(p.blocks <= 2, `quarter pass against per pixel: ${p.blocks} codes`);
  // The baked noise texture is the harness generator's field within one code, on first use and again
  // once the copy was released or the context lost.
  const bake = await runBrowserModule<{ codes: number[]; glErr: number }>(`
    import * as THREE from 'three';
    import { bakeCloudNoise, cloudNoiseTarget } from './packages/library/sdk/three/core/cloudVolume';
    import { createCloudField } from './packages/engine-core/tests/support/cloudField';
    export async function run() {
      const renderer = new THREE.WebGLRenderer(), gl = renderer.getContext();
      const want = createCloudField(), got = new Uint8Array(128 * 128 * 4);
      const farthest = () => {
        bakeCloudNoise(renderer);
        let worst = 0;
        for (let z = 0; z < 128; z += 1) {
          renderer.setRenderTarget(cloudNoiseTarget(), z);
          gl.readPixels(0, 0, 128, 128, gl.RGBA, gl.UNSIGNED_BYTE, got);
          for (let i = 0; i < 16384; i += 1) for (let c = 0; c < 2; c += 1)
            worst = Math.max(worst, Math.abs(got[i * 4 + c] - want[(z * 16384 + i) * 2 + c]));
        }
        renderer.setRenderTarget(null);
        return worst;
      };
      const first = farthest();
      cloudNoiseTarget().dispose();
      const released = farthest();
      const loss = gl.getExtension('WEBGL_lose_context');
      const next = (name) => new Promise((done) => renderer.domElement.addEventListener(name, done, { once: true }));
      const lost = next('webglcontextlost'); loss.loseContext(); await lost;
      const back = next('webglcontextrestored'); setTimeout(() => loss.restoreContext()); await back;
      return { codes: [first, released, farthest()], glErr: gl.getError() };
    }
  `);
  assert.ok(bake.codes.every((c) => c <= 1) && bake.glErr === 0, `noise bake: ${bake.codes} codes`);
  console.log(`cloudRadiance: ok (lutAnaDiff=${p.maxDiff}, nStormLuma=${lum(nS!).toFixed(4)})`);
};

registerTest(run());
