import assert from 'node:assert/strict';
import { GOLDEN, NIGHT, NOON, UNREAD, baseAtmosphere, testCamera } from '../support/worldatmo';
import { repoSource } from '../../../engine-core/tests/support/look';
import { resolveLook } from '../../../engine-core/src/compiler/look/resolve';
import { atmosphereFromLook, deriveTimeStages } from '../../../library/sdk/spec/lookAtmosphere';
import { runBrowserModule } from '../../../engine-core/tests/support/chromeHarness';
import { registerTest } from '../../../engine-core/tests/support/pending';

interface LookProbe {
  readonly sunIntensity: number;
  readonly sunColor: readonly number[];
  readonly exposure: number;
  readonly iblWarmth: number;
  readonly envPresent: boolean;
}

// Real Chrome WebGL2: look-driven sun, GPU PMREM IBL, weather-dependent reflections, live uRainHaze & restore.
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
      readonly rainFirst: {
        readonly reused: boolean;
        readonly rgb: readonly number[];
      };
      readonly rainRestore: {
        rebuilt: boolean;
        envRgb: number[];
        opaqueRgb: number[];
      };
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
    import { sampleWorldTime } from './packages/library/sdk/three/core/worldAtmoMath';
    import { createAshfoxWorldAtmosphere } from './packages/library/sdk/three/adapters/v185';
    ${UNREAD}
    export async function run(p: any) {
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(16, 16, false); renderer.toneMapping = THREE.LinearToneMapping;
      const gl = renderer.getContext(), unread = unreadDraws(renderer);
      let detachRestoredExposure = true, rainEnvReused = true, restoreErr = 0, preRestoreErr = 0;
      let goldenSkySunB, noonSkySunB, switchExposure;
      const rainCycle: number[][] = [];
      let rainFirst = { reused: false, rgb: [0, 0, 0] }, rainRestore = { rebuilt: false, envRgb: [0, 0, 0], opaqueRgb: [0, 0, 0] };
      const px = new Uint8Array(4);
      const readCenter = (s: THREE.Scene, cam: THREE.Camera): [number, number, number] => { renderer.setClearColor(0x000000, 1); renderer.render(s, cam); gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return [px[0]!, px[1]!, px[2]!]; };
      const loseRestore = async () => {
        const ext = gl.getExtension('WEBGL_lose_context')!;
        const wait = (ev: string) => new Promise<void>((r) => renderer.domElement.addEventListener(ev, () => r(), { once: true }));
        renderer.domElement.addEventListener('webglcontextlost', (e) => e.preventDefault(), { once: true });
        const lost = wait('webglcontextlost'); ext.loseContext(); await lost;
        await new Promise((r) => setTimeout(r, 0));
        const rest = wait('webglcontextrestored'); ext.restoreContext(); await rest;
      };
      const scene = new THREE.Scene(), root = new THREE.Group();
      const atmo = createAshfoxWorldAtmosphere(scene, renderer), cam = new THREE.PerspectiveCamera(48, 1, 0.25, 600);
      const attach = (atmosphere: any, stage: any, cameraSpawn: any, timeStages = [stage]) => {
        root.userData.worldMeta = { size: 256, worldState: { defaultStage: stage.stage, timeStages }, atmosphere, cameraSpawn };
        atmo.attach(root, cam);
      };
      const runLook = async (mode: 'noon' | 'overcast' | 'golden', atmosphere: any, stage: any, cameraSpawn: any) => {
        if(mode==='overcast') stage={...stage,sunKeyRgb:atmosphere.sunKeyRgb,photometry:{...stage.photometry,sunLux:stage.photometry.sunLux/2}};
        if (mode === 'noon') cam.position.set(0, 4, 0);
        attach(atmosphere, stage, cameraSpawn, mode === 'golden' ? [p.NOON, stage, p.NIGHT] : [stage]);
        if (mode === 'noon') atmo.setStage(stage, { weatherMultiplier: 1.8 });
        // No surface reads the light of the overcast sky or of the first rain of noon.
        unread(mode === 'golden' ? undefined : LIGHT_BAKES);
        atmo.setEnabled(true);
        unread();
        const envRain = scene.environment;
        if (mode === 'noon') atmo.setStage(stage, { weatherMultiplier: 1, bake: true });
        const sun = scene.getObjectByName('ashfoxWorldSunLight') as THREE.DirectionalLight;
        const probeScene = new THREE.Scene(), probeCam = new THREE.PerspectiveCamera(40, 1, 0.1, 20);
        probeCam.position.set(0, -3.5, 0.01); probeCam.lookAt(0, 0, 0);
        const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.25 }));
        probeScene.add(sphere); probeScene.environment = scene.environment;
        const sphereRgb = mode === 'noon' || mode === 'golden' ? readCenter(probeScene, probeCam) : [];
        const out = { sunIntensity: sun.intensity, sunColor: sun.color.toArray(), exposure: renderer.toneMappingExposure, iblWarmth: sphereRgb.length && (sphereRgb[0] + 1) / (sphereRgb[2] + 1), sphereRgb, envPresent: scene.environment instanceof THREE.Texture };
        if (mode === 'golden') {
          goldenSkySunB = atmo.getSunColor().b;
          atmo.setStage(p.NOON);
          noonSkySunB = atmo.getSunColor().b;
          switchExposure = renderer.toneMappingExposure;
        } else if (mode === 'noon') {
          const opaque = new THREE.Mesh(sphere.geometry, new THREE.MeshStandardMaterial({ color: 0x3377ee, metalness: 0, roughness: 0.5 }));
          probeScene.remove(sphere); probeScene.add(opaque); atmo.prepareRoot(probeScene);
          const reflScene = new THREE.Scene(); reflScene.add(sphere); atmo.prepareRoot(reflScene);
          const farCam = new THREE.PerspectiveCamera(40, 1, 0.1, 400), farO = new THREE.Scene(), farR = new THREE.Scene();
          const fGeo = new THREE.PlaneGeometry(160, 160), fOM = new THREE.Mesh(fGeo, opaque.material), fRM = new THREE.Mesh(fGeo, sphere.material);
          fOM.position.z = fRM.position.z = -150; farO.add(fOM); farR.add(fRM); farO.fog = farR.fog = scene.fog; atmo.prepareRoot(farO); atmo.prepareRoot(farR);
          const sky = (tx: number, ty: number, tz: number) => { cam.lookAt(tx, ty, tz); cam.updateMatrixWorld(true); atmo.updateStill(cam); renderer.toneMapping = THREE.AgXToneMapping; const r = readCenter(scene, cam); renderer.toneMapping = THREE.LinearToneMapping; return [r[0] + r[1] + r[2], Math.max(...r)] as const; };
          const env0 = scene.environment;
          const mirror = new THREE.Scene(), rawSph = new THREE.Mesh(sphere.geometry, new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.25 }));
          mirror.add(rawSph);
          const surfaces = () => {
            probeScene.environment = reflScene.environment = farO.environment = farR.environment = scene.environment;
            farO.fog = farR.fog = scene.fog; atmo.updateStill(farCam);
            const oRgb = readCenter(probeScene, probeCam), rRgb = readCenter(reflScene, probeCam);
            // Keep the clear-sky reflection inside the 8-bit probe's gamut.
            renderer.toneMapping = THREE.AgXToneMapping;
            const fORgb = readCenter(farO, farCam), fRRgb = readCenter(farR, farCam);
            renderer.toneMapping = THREE.NoToneMapping;
            return [...oRgb, ...rRgb, ...fORgb, ...fRRgb];
          };
          // Night reads sky and fog only. Overcast reads just the two fog densities.
          for (const [id, time] of [stage, p.defaultNight].entries()) for (const w of [1, 1.25, 1.8, 1]) {
            const rain = Math.min(1, (w - 1) / 0.8), reflect = id === 0 && w !== 1.25;
            if (rainCycle.length) atmo.setStage(time, { weatherMultiplier: w, bake: reflect });
            if (scene.environment !== env0) rainEnvReused = false;
            atmo.setWetness({ rainIntensity: rain, surfaceWetness: 0 });
            const rgb = reflect ? surfaces() : [];
            atmo.setWetness({ rainIntensity: rain, surfaceWetness: rain });
            const row = [id, w, (scene.fog as THREE.FogExp2).density, atmo.getWaterEnv().aerial?.uAerialFogDensity.value ?? -1];
            if (w !== 1.25) row.push(sky(0, 40, -60)[0], sky(0, 6, -60)[0]);
            const sd = atmo.getSunDirection();
            if (reflect) row.push(sky(sd.x * 60, Math.max(10, sd.y * 60), sd.z * 60)[1], ...rgb);
            if (reflect && w === 1 && rainCycle.length) {
              mirror.environment = scene.environment;
              rainFirst = { reused: env0 === envRain, rgb: readCenter(mirror, probeCam) };
            }
            rainCycle.push(row);
          }
          fGeo.dispose();
          // Restore must bake the current rain even when the previous environment was dry.
          atmo.setStage(stage, { weatherMultiplier: 1.8 });
          atmo.setWetness({ rainIntensity: 1, surfaceWetness: 0 });
          preRestoreErr = gl.getError(); await loseRestore(); atmo.updateStill(cam);
          while (gl.getError()); // Three disposes pre-loss handles on the restored context.
          mirror.environment = scene.environment; probeScene.environment = scene.environment;
          rainRestore = { rebuilt: scene.environment !== env0 && scene.environment instanceof THREE.Texture, envRgb: readCenter(mirror, probeCam), opaqueRgb: readCenter(probeScene, probeCam) };
          atmo.setStage({ ...stage, fogDensity: 0 }, { weatherMultiplier: 1.8 });
          if (scene.fog?.density !== 0) throw new Error('Zero fog must remain clear in rain');
          restoreErr = gl.getError(); rawSph.material.dispose(); opaque.material.dispose();
        }
        sphere.geometry.dispose(); sphere.material.dispose();
        atmo.detach(); if (renderer.toneMappingExposure !== 1) detachRestoredExposure = false;
        return out;
      };
      try {
        const overcast = await runLook('overcast', p.overcast, p.NOON, p.cams[1]);
        const golden = await runLook('golden', p.golden, p.GOLDEN, p.cams[2]);
        const sunlit = await runLook('noon', p.sunlit, p.defaultNoon, p.cams[0]);
        attach(p.sunlit, p.defaultNoon, undefined, p.defaultStages);
        let ground: () => number;
        const shadowScene = new THREE.Scene(), shadowAtmo = createAshfoxWorldAtmosphere(shadowScene, undefined, {
          startSky: (_, __, fill) => { ground = () => fill.groundColor.r * fill.intensity; },
        });
        shadowAtmo.attach(root.clone(), cam);
        shadowAtmo.setEnabled(true);
        const bounce = [1, .5].map(scale => {
          const photometry = p.GOLDEN.photometry;
          shadowAtmo.setStage({ ...p.GOLDEN, sunElevationDeg: 12, photometry: { ...photometry, skyCdM2: photometry.skyCdM2 * scale } });
          return ground();
        });
        if (!(Math.abs(bounce[0] / bounce[1] - 2) < 1e-6)) throw new Error('Ground bounce must scale linearly with sky luminance: ' + bounce);
        const probe = (sc: THREE.Scene, a: typeof atmo) => (st: any, wm: number) => {
          a.setStage(st, { weatherMultiplier: wm });
          const ls: THREE.DirectionalLight[] = [];
          sc.traverse((o) => { if ((o as THREE.DirectionalLight).isDirectionalLight) ls.push(o as THREE.DirectionalLight); });
          return { keys: ls.map((l) => [l.color.r * l.intensity, l.color.g * l.intensity, l.color.b * l.intensity]), hemi: a.getWaterEnv().skyIrradiance.toArray() };
        };
        const lum = (c: readonly number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
        const els = [-6.1, -6.01, -6.001, -6, -5.999, -5.99, -5.9, -3, 0, 18, 48, -16], twSteps: number[][] = [];
        const sample = (el: number) => sampleWorldTime(p.defaultNight, p.defaultNoon, (el+16)/64);
        const pUnsh = probe(scene, atmo), pSh = probe(shadowScene, shadowAtmo);
        for (const [sh, pr] of [[false, pUnsh], [true, pSh]] as const) for (const wm of [1, 1.8]) {
          const f = els.map((el) => pr(sample(el), wm));
          const r = [...els].reverse().map((el) => pr(sample(el), wm));
          const synced = f.every((x) => x.keys.length > 0 && x.keys.every((k) => k.every(Number.isFinite) && Math.abs(lum(k) - lum(x.keys[0]!)) < 1e-6) && x.hemi.every(Number.isFinite));
          twSteps.push([+sh, wm, ...f.map((x) => lum(x.keys[0]!)), ...f.map((x, i) => Math.max(...x.keys.map((k, j) => Math.abs(lum(k) - lum(r[els.length - 1 - i]!.keys[j]!))))), +synced]);
        }
        const ambClear = [[0.88, 0.91, 0.96], [0.9, 0.3, 0.2], [0.2, 0.3, 0.9]].map((a) => pUnsh({ ...p.defaultNoon, ambientRgb: a }, 1));
        const ambRain = [[0.9, 0.3, 0.2], [0.2, 0.3, 0.9]].map((a) => pUnsh({ ...p.defaultNoon, ambientRgb: a }, 1.8));
        pUnsh(p.defaultNight, 1);
        const ambRec = pUnsh({ ...p.defaultNoon, ambientRgb: [0.88, 0.91, 0.96] }, 1);
        shadowAtmo.dispose();
        return { sunlit, overcast, golden, detachRestoredExposure, goldenSkySunB, noonSkySunB, switchExposure, rainCycle, rainEnvReused, rainFirst, rainRestore, twSteps, ambClear, ambRain, ambRec, glErr: preRestoreErr || restoreErr };
      } finally { atmo.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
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
      cams: [testCamera(0.1), testCamera(0.3), testCamera(-0.4)],
    },
  );
  assert.equal(result.glErr, 0, 'zero WebGL2 errors during real PMREM IBL baking');
  const { sunlit: s, overcast: o, golden: g } = result;
  assert.ok(s.envPresent && o.envPresent && g.envPresent && result.detachRestoredExposure);
  assert.ok(s.sunIntensity > o.sunIntensity && s.sunColor[0]! > s.sunColor[2]!);
  assert.ok(g.sunColor[0]! > g.sunColor[2]! * 1.4);
  const br = [g, s, o].map((p) => (p.sunColor[0]! > 0 ? p.sunColor[2]! / p.sunColor[0]! : NaN));
  assert.ok(br.every(Number.isFinite) && br[0]! < br[1]! && br[1]! < br[2]!);
  const noon = 2 ** -defaultNoon.photometry.ev100 / 1.2;
  const golden = 2 ** -GOLDEN.photometry.ev100 / 1.2;
  assert.ok(
    Math.abs(o.exposure / noon - 2 ** 0.3) < 1e-6 &&
      Math.abs(g.exposure / golden - 2 ** -0.4) < 1e-6,
  );
  assert.ok(g.iblWarmth > s.iblWarmth * 1.15);
  assert.ok(result.goldenSkySunB < 0.5 && result.noonSkySunB > 0.7);
  assert.ok(
    Math.abs(result.switchExposure / (2 ** -NOON.photometry.ev100 / 1.2) - 2 ** -0.4) < 1e-6,
  );
  assert.equal(result.rainEnvReused, false, 'weather reaches scene.environment');
  const near = (a: readonly number[], b: readonly number[]) =>
    a.every((v, i) => Math.abs(v - b[i]!) <= 1);
  const chroma = (r: readonly number[]) => Math.max(...r) - Math.min(...r);
  assert.ok(!result.rainFirst.reused && near(result.rainFirst.rgb, s.sphereRgb));
  assert.ok(result.rainRestore.rebuilt && !near(result.rainRestore.envRgb, s.sphereRgb));
  // N2: dry -> overcast -> heavy rain -> dry at noon and night; single extinction & contrast curve.
  for (const id of [0, 1] as const) {
    const label = id === 0 ? 'noon' : 'night';
    const seq = result.rainCycle.filter((r) => r[0] === id);
    for (const r of seq) assert.equal(r[2], r[3], `${label} single fog density w=${r[1]}`);
    const [dry, , heavy, rec] = seq;
    assert.ok(Math.abs(dry![2]! - rec![2]!) < 1e-6 && dry![4] === rec![4], `${label} recovered`);
    // Sunlit white clouds can have less chroma than their darker rain shadows.
    assert.ok(heavy![4]! < dry![4]! && heavy![5]! < dry![5]!, `${label} dimmer sky under rain`);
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
      // Near probes (3.5 m) sit inside ASHFOX_AERIAL_CLEAR_AIR_M (60 m); far probes (150 m) show fog chroma reduction.
      assert.ok(
        near(sO![2]!, sO![0]!) && near(sR![2]!, sR![0]!) && !near(sR![1]!, sR![0]!),
        `near ${sO}/${sR}`,
      );
      assert.ok(chroma(sFO![1]!) < chroma(sFO![0]!) && near(sFO![2]!, sFO![0]!), `farO ${sFO}`);
      assert.ok(
        sFR![1]!.every((v, i) => v < sFR![0]![i]!) && near(sFR![2]!, sFR![0]!),
        `farR ${sFR}`,
      );
      assert.ok(near(result.rainRestore.opaqueRgb, sO![1]!), `restore rain ${sO![1]}`);
    }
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
    ambDef!.hemi.every((v, i) => Math.abs(v - result.ambRec.hemi[i]!) < 1e-6),
    `default noon recovery ${ambDef!.hemi}`,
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
  const harborGolden = harborStages.find((key) => key.stage === 'golden_hour')!;
  assert.equal(defaultNoon.sunElevationDeg, 48);
  assert.equal(harborGolden.sunElevationDeg, 12);
  assert.ok(harborGolden.sunKeyRgb[0] > harborGolden.sunKeyRgb[2] * 2, 'non-anchor golden key');
  console.log('worldlookibl: real WebGL2 sun, PMREM IBL, rain cycle, restore & zero-fog verified');
};

registerTest(runWorldLookIblWebgl());
