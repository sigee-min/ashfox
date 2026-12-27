import assert from 'node:assert/strict';
import { GOLDEN, NIGHT, NOON, baseAtmosphere, testCamera } from '../support/worldatmo';
import { repoSource } from '../support/look';
import { resolveLook } from '../../src/compiler/look/resolve';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { atmosphereFromLook } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import {
  computeWorldStageParams,
  resolveWorldAtmoStage,
} from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

interface LookProbe {
  readonly sunIntensity: number;
  readonly sunColor: readonly number[];
  readonly hemiGround: readonly number[];
  readonly exposure: number;
  readonly iblWarmth: number;
  readonly envPresent: boolean;
}

// Real Chrome WebGL2: look-driven sun, GPU PMREM IBL, option-B rain-free bakes, live uRainHaze & restore.
const runWorldLookIblWebgl = async (): Promise<void> => {
  const span = { start: { offset: 0, line: 1, column: 1 }, end: { offset: 0, line: 1, column: 1 } };
  const defaultLook = resolveLook(
    { preset: { kind: 'default' }, span },
    'world.ashfox',
    repoSource(),
  ).look;
  const defaultStages = deriveTimeStages(defaultLook);
  const defaultNoon = defaultStages.find((s) => s.stage === 'noon')!;
  const defaultNight = defaultStages.find((s) => s.stage === 'night')!;
  const defaultAtmo = atmosphereFromLook(defaultLook);
  const result = await runBrowserModule<
    {
      readonly sunlit: LookProbe & { readonly sphereRgb: readonly number[] };
      readonly overcast: LookProbe;
      readonly golden: LookProbe;
      readonly detachRestoredExposure: boolean;
      readonly goldenSkySunB: number;
      readonly noonSkySunB: number;
      readonly switchExposure: number;
      readonly rainCycle: readonly (readonly number[])[];
      readonly rainEnvReused: boolean;
      readonly rainFirst: { readonly reused: boolean; readonly rgb: readonly number[] };
      readonly rainRestore: { rebuilt: boolean; envRgb: number[]; opaqueRgb: number[] };
      readonly twSteps: readonly (readonly number[])[];
      readonly ambClear: readonly {
        keys: readonly (readonly number[])[];
        hemi: readonly number[];
      }[];
      readonly ambRain: readonly { hemi: readonly number[] }[];
      readonly ambRec: { hemi: readonly number[] };
      readonly glErr: number;
    },
    unknown
  >(
    `
    import * as THREE from 'three';
    import { createAshfoxWorldAtmosphere } from './packages/library/sdk/three/adapters/v185';
    export async function run(p: any) {
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(16, 16, false);
      const gl = renderer.getContext();
      let detachRestoredExposure = true, rainEnvReused = true, restoreErr = 0;
      const rainCycle: number[][] = [];
      let rainFirst = { reused: false, rgb: [0, 0, 0] }, rainRestore = { rebuilt: false, envRgb: [0, 0, 0], opaqueRgb: [0, 0, 0] };
      const px = new Uint8Array(16 * 16 * 4), c = (8 * 16 + 8) * 4;
      const readCenter = (s: THREE.Scene, cam: THREE.Camera): [number, number, number] => { renderer.setClearColor(0x000000, 1); renderer.render(s, cam); gl.readPixels(0, 0, 16, 16, gl.RGBA, gl.UNSIGNED_BYTE, px); return [px[c]!, px[c + 1]!, px[c + 2]!]; };
      const loseRestore = async () => {
        const ext = gl.getExtension('WEBGL_lose_context')!;
        const wait = (ev: string) => new Promise<void>((r) => renderer.domElement.addEventListener(ev, () => r(), { once: true }));
        renderer.domElement.addEventListener('webglcontextlost', (e) => e.preventDefault(), { once: true });
        const lost = wait('webglcontextlost'); ext.loseContext(); await lost;
        await new Promise((r) => setTimeout(r, 0));
        const rest = wait('webglcontextrestored'); ext.restoreContext(); await rest;
      };
      const runLook = async (atmosphere: any, stage: any, cameraSpawn: any, mode?: 'noon' | 'night' | 'rainFirst') => {
        renderer.toneMappingExposure = 1;
        const scene = new THREE.Scene(), root = new THREE.Group();
        root.userData.worldMeta = { size: 256, worldState: { defaultStage: stage.stage, timeStages: [stage] }, atmosphere, cameraSpawn };
        const atmo = createAshfoxWorldAtmosphere(scene, renderer), cam = new THREE.PerspectiveCamera(48, 1, 0.25, 600);
        atmo.attach(root, cam);
        if (mode === 'rainFirst') atmo.setStage(stage, { weatherMultiplier: 1.8 });
        atmo.setEnabled(true);
        const sun = scene.getObjectByName('ashfoxWorldSunLight') as THREE.DirectionalLight, hemi = scene.getObjectByName('ashfoxWorldSkyFill') as THREE.HemisphereLight;
        const probeScene = new THREE.Scene(), probeCam = new THREE.PerspectiveCamera(40, 1, 0.1, 20);
        probeCam.position.set(0, -3.5, 0.01); probeCam.lookAt(0, 0, 0);
        const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.25 }));
        const opaque = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshStandardMaterial({ color: 0x3377ee, metalness: 0, roughness: 0.5 }));
        probeScene.add(sphere); probeScene.environment = scene.environment;
        const sphereRgb = readCenter(probeScene, probeCam);
        const out = { sunIntensity: sun.intensity, sunColor: sun.color.toArray(), hemiGround: hemi.groundColor.toArray(), exposure: renderer.toneMappingExposure, iblWarmth: (sphereRgb[0] + 1) / (sphereRgb[2] + 1), sphereRgb, envPresent: scene.environment instanceof THREE.Texture };
        if (mode === 'rainFirst') {
          const envRain = scene.environment; atmo.setStage(stage, { weatherMultiplier: 1, bake: true });
          probeScene.environment = scene.environment; rainFirst = { reused: scene.environment === envRain, rgb: readCenter(probeScene, probeCam) };
        } else if (mode) {
          probeScene.remove(sphere); probeScene.add(opaque); atmo.prepareRoot(probeScene);
          const reflScene = new THREE.Scene(); reflScene.add(sphere); atmo.prepareRoot(reflScene);
          const farCam = new THREE.PerspectiveCamera(40, 1, 0.1, 400), farO = new THREE.Scene(), farR = new THREE.Scene();
          const fGeo = new THREE.PlaneGeometry(160, 160), fOM = new THREE.Mesh(fGeo, opaque.material), fRM = new THREE.Mesh(fGeo, sphere.material);
          fOM.position.z = fRM.position.z = -150; farO.add(fOM); farR.add(fRM); farO.fog = farR.fog = scene.fog; atmo.prepareRoot(farO); atmo.prepareRoot(farR);
          cam.position.set(0, 4, 0);
          const sky = (tx: number, ty: number, tz: number) => { cam.lookAt(tx, ty, tz); cam.updateMatrixWorld(true); atmo.updateStill(cam); renderer.toneMapping = THREE.LinearToneMapping; renderer.toneMappingExposure = 0.5; const r = readCenter(scene, cam); renderer.toneMapping = THREE.NoToneMapping; renderer.toneMappingExposure = 1; return [Math.max(...r) - Math.min(...r), Math.max(...r)] as const; };
          const env0 = scene.environment, id = mode === 'noon' ? 0 : 1;
          for (const w of [1, 1.25, 1.8, 1]) {
            const rain = w > 1 ? Math.min(1, (w - 1) / 0.8) : 0;
            atmo.setStage(stage, { weatherMultiplier: w, bake: true });
            if (scene.environment !== env0) rainEnvReused = false;
            atmo.setWetness({ rainIntensity: rain, surfaceWetness: 0 });
            probeScene.environment = reflScene.environment = farO.environment = farR.environment = scene.environment;
            farO.fog = farR.fog = scene.fog; atmo.updateStill(farCam);
            const oRgb = readCenter(probeScene, probeCam), rRgb = readCenter(reflScene, probeCam);
            const fORgb = readCenter(farO, farCam), fRRgb = readCenter(farR, farCam);
            atmo.setWetness({ rainIntensity: rain, surfaceWetness: rain });
            const sd = atmo.getSunDirection();
            rainCycle.push([id, w, (scene.fog as THREE.FogExp2).density, atmo.getWaterEnv().aerial?.uAerialFogDensity.value ?? -1, sky(0, 40, -60)[0], sky(0, 6, -60)[0], sky(sd.x * 60, Math.max(10, sd.y * 60), sd.z * 60)[1], ...oRgb, ...rRgb, ...fORgb, ...fRRgb]);
          }
          fGeo.dispose();
          if (mode === 'noon') {
            atmo.setStage(stage, { weatherMultiplier: 1.8, bake: true });
            atmo.setWetness({ rainIntensity: 1, surfaceWetness: 0 });
            await loseRestore(); atmo.updateStill(cam);
            while (gl.getError()); // Three disposes pre-loss handles on the restored context.
            const rawProbe = new THREE.Scene(), rawSph = new THREE.Mesh(sphere.geometry, new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.25 }));
            rawProbe.add(rawSph); rawProbe.environment = scene.environment; probeScene.environment = scene.environment;
            rainRestore = { rebuilt: scene.environment !== env0 && scene.environment instanceof THREE.Texture, envRgb: readCenter(rawProbe, probeCam), opaqueRgb: readCenter(probeScene, probeCam) };
            restoreErr = gl.getError(); rawSph.material.dispose();
          }
        }
        sphere.geometry.dispose(); sphere.material.dispose(); opaque.geometry.dispose(); opaque.material.dispose();
        atmo.detach(); if (renderer.toneMappingExposure !== 1) detachRestoredExposure = false; atmo.dispose();
        return out;
      };
      try {
        await runLook(p.sunlit, p.defaultNoon, p.cams[0], 'rainFirst');
        const overcast = await runLook(p.overcast, p.NOON, p.cams[1]);
        const golden = await runLook(p.golden, p.GOLDEN, p.cams[2]);
        await runLook(p.sunlit, p.defaultNight, p.cams[0], 'night');
        renderer.toneMappingExposure = 1;
        const switchScene = new THREE.Scene(), switchRoot = new THREE.Group();
        switchRoot.userData.worldMeta = { size: 256, worldState: { defaultStage: 'golden_hour', timeStages: [p.NOON, p.GOLDEN, p.NIGHT] }, cameraSpawn: p.cams[3], atmosphere: p.sw };
        const switchAtmo = createAshfoxWorldAtmosphere(switchScene, renderer);
        switchAtmo.attach(switchRoot, new THREE.PerspectiveCamera(46, 1.5, 0.25, 500));
        switchAtmo.setEnabled(true);
        const goldenSkySunB = switchAtmo.getSunColor().b;
        switchAtmo.setStage(p.NOON, { bake: true });
        const noonSkySunB = switchAtmo.getSunColor().b, switchExposure = renderer.toneMappingExposure;
        switchAtmo.dispose();
        const preRestoreErr = gl.getError();
        const sunlit = await runLook(p.sunlit, p.defaultNoon, p.cams[0], 'noon');
        const mkProbe = (shadowed: boolean) => {
          renderer.shadowMap.enabled = shadowed;
          const sc = new THREE.Scene(), rt = new THREE.Group();
          rt.userData.worldMeta = { size: 256, worldState: { defaultStage: p.defaultNoon.stage, timeStages: p.defaultStages }, atmosphere: p.sunlit };
          const a = createAshfoxWorldAtmosphere(sc, renderer);
          a.attach(rt, new THREE.PerspectiveCamera(48, 1, 0.25, 600));
          const read = (st: any, wm: number) => {
            a.setStage(st, { weatherMultiplier: wm });
            const ls: THREE.DirectionalLight[] = [];
            sc.traverse((o) => { if ((o as THREE.DirectionalLight).isDirectionalLight) ls.push(o as THREE.DirectionalLight); });
            const h = sc.getObjectByName('ashfoxWorldSkyFill') as THREE.HemisphereLight;
            return { keys: ls.map((l) => [l.color.r * l.intensity, l.color.g * l.intensity, l.color.b * l.intensity]), hemi: h.color.toArray() };
          };
          return { read, dispose: () => a.dispose() };
        };
        const lum = (c: readonly number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
        const els = [-6.1, -6.01, -6.001, -6, -5.999, -5.99, -5.9, -3, 0, 18, 48, -16], twSteps: number[][] = [];
        const pUnsh = mkProbe(false), pSh = mkProbe(true);
        for (const [sh, pr] of [[false, pUnsh], [true, pSh]] as const) for (const wm of [1, 1.8]) {
          const f = els.map((el) => pr.read({ ...p.defaultNoon, stage: el === -16 ? 'night' : 'dawn', sunElevationDeg: el }, wm));
          const r = [...els].reverse().map((el) => pr.read({ ...p.defaultNoon, stage: el === -16 ? 'night' : 'dawn', sunElevationDeg: el }, wm));
          const synced = f.every((x) => x.keys.length > 0 && x.keys.every((k) => k.every(Number.isFinite) && Math.abs(lum(k) - lum(x.keys[0]!)) < 1e-6) && x.hemi.every(Number.isFinite));
          twSteps.push([+sh, wm, ...f.map((x) => lum(x.keys[0]!)), ...f.map((x, i) => Math.max(...x.keys.map((k, j) => Math.abs(lum(k) - lum(r[els.length - 1 - i]!.keys[j]!))))), +synced]);
        }
        const ambClear = [[0.88, 0.91, 0.96], [0.9, 0.3, 0.2], [0.2, 0.3, 0.9]].map((a) => pUnsh.read({ ...p.defaultNoon, ambientRgb: a }, 1));
        const ambRain = [[0.9, 0.3, 0.2], [0.2, 0.3, 0.9]].map((a) => pUnsh.read({ ...p.defaultNoon, ambientRgb: a }, 1.8));
        pUnsh.read(p.defaultNight, 1);
        const ambRec = pUnsh.read({ ...p.defaultNoon, ambientRgb: [0.88, 0.91, 0.96] }, 1);
        pUnsh.dispose(); pSh.dispose();
        return { sunlit, overcast, golden, detachRestoredExposure, goldenSkySunB, noonSkySunB, switchExposure, rainCycle, rainEnvReused, rainFirst, rainRestore, twSteps, ambClear, ambRain, ambRec, glErr: preRestoreErr || restoreErr };
      } finally { renderer.dispose(); renderer.forceContextLoss(); }
    }
  `,
    {
      NOON,
      defaultNoon,
      defaultStages,
      defaultNight,
      GOLDEN,
      NIGHT,
      sunlit: defaultAtmo,
      overcast: baseAtmosphere({
        preset: 'overcast_moody',
        photometry: defaultAtmo.photometry.map(a => ({ ...a, sunLux: a.sunLux / 2 })),
        sunKeyRgb: [0.72, 0.74, 0.78],
        skyBounceRgb: [0.34, 0.38, 0.46],
        groundBounceRgb: [94, 102, 88],
        exposureEv: 0.2,
      }),
      golden: baseAtmosphere({
        preset: 'golden_hour',
        sunElevationDeg: 22,
        sunKeyRgb: [1.08, 0.837, 0.449],
        groundBounceRgb: [180, 90, 40],
        exposureEv: -0.5,
      }),
      sw: baseAtmosphere({
        preset: 'golden_hour',
        sunElevationDeg: 16,
        sunKeyRgb: [1.08, 0.837, 0.449],
        groundBounceRgb: [138, 111, 79],
        exposureEv: -0.5,
      }),
      cams: [testCamera(0.1), testCamera(0.3), testCamera(-0.4), testCamera(-0.5)],
    },
  );
  assert.equal(result.glErr, 0, 'zero WebGL2 errors during real PMREM IBL baking');
  const { sunlit: s, overcast: o, golden: g } = result;
  assert.ok(s.envPresent && o.envPresent && g.envPresent && result.detachRestoredExposure);
  assert.ok(s.sunIntensity > o.sunIntensity && s.sunColor[0]! > s.sunColor[2]!);
  assert.ok(g.sunColor[0]! > g.sunColor[2]! * 1.4);
  const br = [g, s, o].map((p) => (p.sunColor[0]! > 0 ? p.sunColor[2]! / p.sunColor[0]! : NaN));
  assert.ok(br.every(Number.isFinite) && br[0]! < br[1]! && br[1]! < br[2]!);
  assert.ok(Math.abs(o.exposure - 2 ** 0.3) < 1e-6 && Math.abs(g.exposure - 2 ** -0.4) < 1e-6);
  assert.ok(g.hemiGround[0]! > s.hemiGround[0]! && g.iblWarmth > s.iblWarmth * 1.15);
  assert.ok(result.goldenSkySunB < 0.5 && result.noonSkySunB > 0.7);
  assert.ok(Math.abs(result.switchExposure - 2 ** -0.5) < 1e-6);
  assert.equal(result.rainEnvReused, true, 'weatherMultiplier reuses scene.environment');
  const near = (a: readonly number[], b: readonly number[]) =>
    a.every((v, i) => Math.abs(v - b[i]!) <= 1);
  const chroma = (r: readonly number[]) => Math.max(...r) - Math.min(...r);
  assert.ok(result.rainFirst.reused && near(result.rainFirst.rgb, s.sphereRgb));
  assert.ok(result.rainRestore.rebuilt && near(result.rainRestore.envRgb, s.sphereRgb));
  // N2: dry -> overcast -> heavy rain -> dry at noon and night; single extinction & contrast curve.
  for (const id of [0, 1] as const) {
    const label = id === 0 ? 'noon' : 'night';
    const seq = result.rainCycle.filter((r) => r[0] === id);
    for (const r of seq) assert.equal(r[2], r[3], `${label} single fog density w=${r[1]}`);
    const [dry, , heavy, rec] = seq;
    assert.ok(Math.abs(dry![2]! - rec![2]!) < 1e-6 && dry![4] === rec![4], `${label} recovered`);
    assert.ok(heavy![4]! <= dry![4]! && heavy![5]! <= dry![5]!, `${label} low chroma under rain`);
    const c = [5, 15, 30, 60].map((d) => Math.exp(-(heavy![2]! - dry![2]!) * d));
    // Single authored weatherMultiplier curve without hidden extra rain multiplier.
    assert.ok(
      c[0]! > c[1]! && c[1]! > c[2]! && c[2]! > c[3]! && c[0]! > 0.95 && c[3]! < 1,
      `${label} contrast=${c}`,
    );
    if (id === 0) {
      const [sO, sR, sFO, sFR] = [7, 10, 13, 16].map((i) =>
        [dry!, heavy!, rec!].map((r) => r.slice(i, i + 3)),
      );
      assert.ok(heavy![6]! <= dry![6]!, 'heavy rain bounds solar clipping');
      // Near probes (3.5 m) sit inside ASHFOX_AERIAL_CLEAR_AIR_M (40 m); far probes (150 m) show fog chroma reduction.
      assert.ok(
        near(sO![1]!, sO![0]!) && near(sO![2]!, sO![0]!) && near(sR![1]!, sR![0]!),
        `near ${sO}/${sR}`,
      );
      assert.ok(chroma(sFO![1]!) < chroma(sFO![0]!) && near(sFO![2]!, sFO![0]!), `farO ${sFO}`);
      assert.ok(chroma(sFR![1]!) < chroma(sFR![0]!) && near(sFR![2]!, sFR![0]!), `farR ${sFR}`);
      assert.ok(near(result.rainRestore.opaqueRgb, sO![1]!), `restore rain ${sO![1]}`);
    }
  }
  for (const [patch, fog, sky] of [
    [{ fogDensity: 0 }, 0, defaultNoon.skyColor],
    [{ skyColor: '#112233', fogDensity: 0.005 }, 0.005, '#112233'],
  ] as const) {
    const st = resolveWorldAtmoStage(
      { defaultStage: 'noon', timeStages: [{ ...defaultNoon, ...patch }] },
      'noon',
      undefined,
      defaultAtmo,
    );
    assert.equal(computeWorldStageParams(st, 1.8, false).fogDensity === 0, fog === 0, `fog ${fog}`);
    assert.ok(st.skyColor === sky && st.fogDensity === fog);
  }
  for (const row of result.twSteps) {
    const kl = row.slice(2, 14);
    const [d1, d2, d3] = [
      Math.abs(kl[4]! - kl[2]!),
      Math.abs(kl[5]! - kl[1]!),
      Math.abs(kl[6]! - kl[0]!),
    ];
    assert.ok(
      row[26] === 1 && Math.max(...row.slice(14, 26)) < 1e-6,
      `tw sync/rev s=${row[0]} w=${row[1]}`,
    );
    assert.ok(
      d1 < 0.005 && d1 < d2 && d2 < d3 && kl[9]! < kl[10]! && kl[11]! > kl[3]!,
      `tw continuity s=${row[0]} w=${row[1]} d=${[d1, d2, d3]}`,
    );
  }
  const [ambDef, ambWarm, ambCool] = result.ambClear;
  const rb = (c: readonly number[]) => c[0]! / Math.max(c[2]!, 1e-6);
  assert.ok(
    rb(ambWarm!.hemi) > rb(ambDef!.hemi) && rb(ambDef!.hemi) > rb(ambCool!.hemi),
    `clear ambientRgb R/B ${[ambWarm, ambDef, ambCool].map((x) => rb(x!.hemi))}`,
  );
  assert.deepEqual([ambWarm!.keys, ambCool!.keys], [ambDef!.keys, ambDef!.keys]);
  assert.ok(rb(result.ambRain[0]!.hemi) > rb(result.ambRain[1]!.hemi), 'rain ambientRgb R/B');
  assert.ok(
    ambDef!.hemi.every((v, i) => Math.abs(v - result.ambRec.hemi[i]!) < 1e-6) &&
      Math.abs(ambDef!.hemi[2]! / ambDef!.hemi[0]! - 1.644 / 0.747) < 0.05,
    `default noon calibration/recovery ${ambDef!.hemi}`,
  );
  // A2 (#3493): unified solar anchor, non-anchor golden key, and continuous light schedule.
  const harborLook = resolveLook(
    {
      preset: { kind: 'default', id: 'sunlit_voxel' },
      sunElevationDeg: 12,
      sunAzimuthDeg: 42,
      span,
    },
    'world.ashfox',
    repoSource(),
  ).look;
  const harborStages = deriveTimeStages(harborLook);
  const harborGolden = resolveWorldAtmoStage(
    { defaultStage: harborLook.anchorStage, timeStages: harborStages },
    'golden_hour',
    undefined,
    atmosphereFromLook(harborLook),
  );
  const defaultNoonP = computeWorldStageParams(
    resolveWorldAtmoStage(
      { defaultStage: 'noon', timeStages: defaultStages },
      'noon',
      undefined,
      defaultAtmo,
    ),
    1,
    false,
  );
  const harborGoldenP = computeWorldStageParams(harborGolden, 1, false);
  const harborNightP = computeWorldStageParams(
    resolveWorldAtmoStage(
      { defaultStage: 'noon', timeStages: harborStages },
      'night',
      undefined,
      atmosphereFromLook(harborLook),
    ),
    1,
    false,
  );
  assert.equal(defaultNoon.sunElevationDeg, 48);
  assert.equal(harborGolden.sunElevationDeg, 12);
  assert.ok(harborGolden.sunKeyRgb[0] > harborGolden.sunKeyRgb[2] * 2, 'non-anchor golden key');
  assert.ok(
    defaultNoonP.schedule.emissionLevel === 0 &&
      harborGoldenP.schedule.emissionLevel === 0.25 &&
      harborNightP.schedule.emissionLevel === 1 &&
      harborGoldenP.schedule.outdoorLightLevel <= harborNightP.schedule.outdoorLightLevel,
    `unified schedule ${JSON.stringify([defaultNoonP.schedule, harborGoldenP.schedule, harborNightP.schedule])}`,
  );
  console.log('worldlookibl: real WebGL2 sun, PMREM IBL, rain cycle, restore & zero-fog verified');
};

registerTest(runWorldLookIblWebgl());
