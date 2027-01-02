import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../../engine-core/src';
import { readResolvedLook } from '../../../library/sdk/spec/lookWire';
import { atmosphereFromLook } from '../../../library/sdk/spec/lookAtmosphere';
import { WetnessController } from '../../../library/sdk/spec/wetness';
import { readRegionalWorld } from '../../../engine-core/src/compiler/directory/regionalWorld';
import { resolveLook } from '../../../engine-core/src/compiler/look/resolve';
import {
  GOLDEN,
  NIGHT,
  NOON,
  UNREAD,
  baseAtmosphere,
  WORLD_SKY_FRAGMENT_GLSL,
} from '../support/worldatmo';
import {
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../../../engine-core/tests/support/chromeHarness';
import * as THREE from 'three';
import { computeCloudFieldWindow } from '../../../library/sdk/three/core/cloudVolume';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { regionalSource } from '../support/regionalworld';

const run = async (): Promise<void> => {
  const sdks = generateAllRuntimeSdks(['world.alpine']);
  const threeTs = sdks.three[0]!.content;
  assert.ok(sdks.bevy.some((f) => f.fileName === 'bevy/Cargo.toml'));

  const glErr = await runBrowserModule<number, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    ${UNREAD}
    export async function run(p: any) {
      const { GOLDEN, NIGHT, NOON } = p;
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      // No check reads rendered pixels or baked IBL; keep linking and submitting every draw.
      unreadDraws(renderer)(/^/);
      // Keeps the linked sky programs. Every atmosphere below still bakes its own light.
      const releaseSky = registerSkyBakeOwner(renderer);
      try {
        // 2b. Independent moon and diffuse sky, with or without shadow maps. The sky map does not
        // depend on them, so the cloudy one of each key and sky is baked with shadows only.
        const readFill = (s: THREE.Scene, n: number, atmo: any) => {
          const sky = atmo.getWaterEnv().skyIrradiance;
          const keys: number[] = [];
          s.traverse((o) => { if ((o as THREE.DirectionalLight).isDirectionalLight) keys.push((o as THREE.DirectionalLight).intensity); });
          eq(keys.length, n, 'directional key count');
          return { hemi: Math.PI * (0.2126 * sky.r + 0.7152 * sky.g + 0.0722 * sky.b), keys, env: s.environmentIntensity };
        };
        for (const shadowed of [true, false]) {
          for (const [key, sky] of [[true, true], [false, true], [true, false], [false, false]]) {
            renderer.shadowMap.enabled = shadowed;
            const scene = new THREE.Scene();
            const root = new THREE.Group();
            const stages=[NOON,GOLDEN,NIGHT].map(s=>{const a=s.photometry; return {...s,photometry:{...a,sunLux:key?a.sunLux:0,moonLux:key?a.moonLux:0,skyCdM2:sky?a.skyCdM2:0}}});
            root.userData.worldMeta={size:64,atmosphere:{...p.atmosphere,clouds:{...p.atmosphere.clouds,coverage:shadowed?p.atmosphere.clouds.coverage:0}},worldState:{defaultStage:'noon',timeStages:stages}};
            scene.add(root);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer);
            atmo.attach(root, new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000));
            eq(atmo.setEnabled(true), true, 'nightFill enable');
            const count = shadowed ? STOCK_QUALITY.balanced.csmCascades : 1;
            const day = readFill(scene, count, atmo);
            const noon = NOON.photometry, scale = 2 ** -noon.ev100 / 1.2;
            eq(renderer.toneMappingExposure, scale, 'noon camera gain');
            ok(Math.abs(day.keys[0] - (key ? 100000 : 0)) < 1e-6, 'normal illuminance');
            ok(Math.abs(day.hemi - (sky ? Math.PI * noon.skyCdM2 : 0)) < 1e-6, 'hemispheric illuminance');
            atmo.setStage(stages[2]);
            const night = readFill(scene, count, atmo);
            ok(night.keys.every(k => key ? k > 0 && k < day.keys[0] : k === 0), "moon follows key");
            ok(sky ? night.hemi > 0 && night.env > 0 : night.hemi === 0 && night.env === 0, "sky follows bounce");
            atmo.setStage({ ...stages[1], sunElevationDeg: 0 });
            ok(readFill(scene, count, atmo).keys.every(k => k === 0), "sun stops at horizon");
            atmo.setStage({ ...stages[1], sunElevationDeg: -4 });
            eq(readFill(scene, count, atmo).hemi > 0, sky, "twilight sky");
            eq(atmo.resetStage(), true, 'resetStage');
            ok(Math.abs(readFill(scene, count, atmo).hemi - day.hemi) < 1e-6, 'reset restores hemi');
            atmo.dispose();
            eq(renderer.toneMapping, THREE.NoToneMapping, 'restore host tone mapping');
          }
        }

        // 2f. Canopy visibility is captured once per interval and restored on disable, release, detach, or dispose.
        {
          const mk = (visible = true) => {
            const mat = new THREE.MeshBasicMaterial();
            const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
            mesh.userData.ashfoxRole = 'canopy_mist';
            return ((mesh.visible = visible), { mesh, mat });
          };
          const a = mk(true), aHid = mk(false), b = mk(true), c = mk(true);
          const aRoot = new THREE.Group().add(a.mesh, aHid.mesh);
          const bRoot = new THREE.Group().add(b.mesh);
          const world = new THREE.Group().add(aRoot, bRoot);
          const vis = (ms: readonly { readonly mesh: THREE.Mesh }[]) => ms.map((x) => +x.mesh.visible).join('');
          const atmo = createAshfoxWorldAtmosphere(new THREE.Scene());
          atmo.attach(world);
          atmo.setEnabled(true);
          eq(vis([a, aHid, b]), '000', 'suppressed on enable');
          atmo.prepareRoot(aRoot);
          atmo.prepareRoot(aRoot, [a.mesh, aHid.mesh]);
          atmo.releaseRoot(aRoot);
          eq(vis([a, aHid]), '10', 'released canopy restored immediately');
          a.mesh.visible = false;
          atmo.setEnabled(false);
          eq(vis([a, b]), '01', 'disable restores retained, leaves released');
          atmo.setEnabled(true);
          eq(vis([a, b]), '00', 'enable toggles retained, leaves released');
          atmo.prepareRoot(aRoot, [a.mesh]);
          atmo.prepareRoot(bRoot, [c.mesh]);
          eq(vis([a, b, c]), '010', 'rebind suppresses and partial replace restores dropped');
          atmo.prepareRoot(aRoot, [a.mesh, aHid.mesh]);
          atmo.releaseRoot(aRoot);
          eq(vis([a, aHid]), '00', 'rebind preserves caller-hidden state');
          atmo.detach();
          eq(vis([b, c]), '11', 'detach restores retained canopy');
          atmo.attach(new THREE.Group());
          atmo.setEnabled(true);
          eq(vis([b, c]), '11', 'detached canopy not toggled after re-attach');
          atmo.prepareRoot(bRoot, [b.mesh]);
          eq(b.mesh.visible, false, 'rebound root suppressed before dispose');
          atmo.dispose();
          eq(b.mesh.visible, true, 'dispose restores canopy');
          for (const item of [a, aHid, b, c]) (item.mesh.geometry.dispose(), item.mat.dispose());
        }
        // 2g. Rigged camera world pose anchors sky centering (in parent space) and uCloudCamPos across update/updateStill.
        {
          const mkRig = (rigPos: [number, number, number] | null, skyOff = false) => {
            const s = new THREE.Scene();
            if (skyOff) { s.position.set(10, -5, 20); s.rotation.y = 0.6; }
            const atmo = createAshfoxWorldAtmosphere(s);
            atmo.attach(new THREE.Group());
            atmo.setEnabled(true);
            const sky = s.getObjectByName('ashfoxWorldSky') as THREE.Mesh;
            const uCam = (sky.material as THREE.ShaderMaterial).uniforms.uCloudCamPos!.value as THREE.Vector3;
            const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
            const rig = rigPos ? new THREE.Group() : null;
            if (rig && rigPos) {
              rig.position.set(...rigPos);
              rig.rotation.set(0.2, -0.7, 0.1);
              cam.position.set(1, 2, 3);
              rig.add(cam);
              s.add(rig);
            }
            return { atmo, sky, uCam, cam, rig };
          };
          const near = (a: THREE.Vector3, b: THREE.Vector3, msg: string) =>
            ok(a.distanceTo(b) < 1e-4, msg + ': ' + a.toArray() + ' != ' + b.toArray());
          const skyCenter = (m: THREE.Mesh) => (m.updateWorldMatrix(true, false), m.getWorldPosition(new THREE.Vector3()));
          const flat = mkRig(null), rigged = mkRig([100, 20, -30], true);
          const refScene = new THREE.Scene(), refRig = new THREE.Group().add(new THREE.Object3D());
          refScene.position.set(10, -5, 20); refScene.rotation.y = 0.6;
          refRig.position.copy(rigged.rig!.position); refRig.rotation.copy(rigged.rig!.rotation);
          refRig.children[0]!.position.copy(rigged.cam.position); refScene.add(refRig);
          const worldAt = () => (refScene.updateMatrixWorld(true), refRig.children[0]!.getWorldPosition(new THREE.Vector3()));
          flat.cam.position.copy(worldAt());
          for (const [label, step, dy] of [['update', (a: any, c: THREE.Camera) => a.update(c, 0), 0], ['updateStill', (a: any, c: THREE.Camera) => a.updateStill(c), 0], ['rig-move-update', (a: any, c: THREE.Camera) => a.update(c, 0), 80], ['rig-move-still', (a: any, c: THREE.Camera) => a.updateStill(c), 15]] as const) {
            if (dy) { rigged.rig!.position.x += dy; refRig.position.x += dy; flat.cam.position.copy(worldAt()); }
            const want = worldAt();
            step(flat.atmo, flat.cam);
            step(rigged.atmo, rigged.cam);
            near(rigged.uCam, want, label + ' uCloudCamPos');
            near(rigged.uCam, flat.uCam, label + ' uCloudCamPos flat===rig');
            near(skyCenter(rigged.sky), want, label + ' sky center');
            near(skyCenter(rigged.sky), skyCenter(flat.sky), label + ' sky flat===rig');
            eq(rigged.cam.position.toArray().join(','), '1,2,3', label + ' cam local unchanged');
          }
          flat.atmo.dispose();
          rigged.atmo.dispose();
        }
        // 2e. Canonical sampler budget: heaviest showcase PBR+CSM+point+PCSS+cloud material stays <= 16 (with headroom for GI).
        {
          const t = new THREE.DataTexture(new Uint8Array(16).fill(200), 2, 2); t.needsUpdate = true;
          const pmrem = new THREE.PMREMGenerator(renderer), env = pmrem.fromScene(new THREE.Scene()).texture;
          const geo = new THREE.BoxGeometry();
          geo.setAttribute('_sky_edge', new THREE.BufferAttribute(new Uint8Array(geo.attributes.position.count * 4).fill(255), 4, true));
          geo.setAttribute('_light_st', new THREE.BufferAttribute(new Uint8Array(geo.attributes.position.count * 4).fill(128), 4, true));
          const samplerTypes = [gl.SAMPLER_2D, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY, gl.SAMPLER_2D_ARRAY_SHADOW, gl.SAMPLER_3D, gl.SAMPLER_CUBE, gl.SAMPLER_CUBE_SHADOW];
          renderer.shadowMap.enabled = true; // An atmosphere picks its sun when it attaches.
          for (const [tier, maxWithoutGi] of [['high', 14], ['ultra', 15]] as const) {
            const s = new THREE.Scene(), r = new THREE.Group(), c = new THREE.PerspectiveCamera(56, 1, 0.25, 400);
            c.position.set(6, 6, 6); c.lookAt(0, 0, 0); s.environment = env;
            const mat = new THREE.MeshStandardMaterial({ name: 'showcase_heavy_atlas_opaque', map: t, normalMap: t, roughnessMap: t, metalnessMap: t, aoMap: t, emissiveMap: t });
            const m = new THREE.Mesh(geo, mat); m.receiveShadow = true; r.add(m); s.add(r);
            for (let i = 0; i < 2; i++) { const pl = new THREE.PointLight(0xffaa55, 4, 20); pl.castShadow = true; pl.position.set(i * 2 - 1, 3, 2); s.add(pl); }
            const a = createAshfoxWorldAtmosphere(s, renderer, { quality: tier });
            a.attach(r, c); a.setEnabled(true); a.update(c, 0.1); renderer.render(s, c);
            const prog = (renderer.properties.get(mat) as any)?.currentProgram?.program as WebGLProgram | undefined;
            ok(prog && gl.getProgramParameter(prog, gl.LINK_STATUS), tier + ' heavy atlas program linked');
            let count = 0; const names: string[] = [];
            for (let i = 0, n = gl.getProgramParameter(prog!, gl.ACTIVE_UNIFORMS); i < n; i++) {
              const info = gl.getActiveUniform(prog!, i);
              if (info && samplerTypes.includes(info.type)) { count += info.size; names.push(info.name); }
            }
            ok(count <= maxWithoutGi, tier + ' samplers ' + count + ' > ' + maxWithoutGi + ': ' + names.join(','));
            a.dispose(); mat.dispose();
          }
          env.dispose(); pmrem.dispose(); geo.dispose(); t.dispose();
        }
        return gl.getError();
      } finally {
        releaseSky();
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    { GOLDEN, NIGHT, NOON, atmosphere: baseAtmosphere() },
  );
  assert.equal(glErr, 0, 'zero WebGL2 errors in sdkatmo');
  // Physical clouds/fog/weather DSL & three-engine weather/atmosphere wire parity.
  // The look of a world that states `look`, read and resolved as the writer of a regional world does.
  const resolved = (name: string, look: string, design = '') => {
    const world = readRegionalWorld(
      regionalSource({
        'a/m.ashfox': `ashfox 1\nmodule m { ${design} }`,
        'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; import "./m.ashfox" as m;
          export terrain flat { base = 7m; relief = 4m; sea = 4m; top = ground.GrassTopSurface; }
          export look sky { ${look} } }`,
        'a/w.ashfox': `ashfox 1 world ${name} { import "./kit.ashfox" as k; seed = 7; block = 1m;
          terrain ground { preset = k.flat; size = (64m, 64m); } }`,
      }),
    );
    const stated = world.input.packs
      .flatMap((pack) => Object.values(pack.content))
      .find((content) => content.kind === 'look')!;
    return resolveLook(stated.look, stated.sources[0]!, world.read).look;
  };
  const phys = (name: string, body: string) =>
    atmosphereFromLook(resolved(name, `preset = sunlit_voxel; ${body}`));
  const body =
    'clouds { altitude = 180; coverage = 0.72; density = 1.6; contrast = 1.35; } fog { density = 0.0025; height_falloff = 0.02; } weather { rain = 0.5; wetness = 0.8; puddle_level = 0.6; ripple_rate = 0; }';
  const aAtmo = phys('phys_a', body);
  assert.deepEqual(aAtmo, phys('renamed_b', body));
  assert.deepEqual(aAtmo.clouds, { altitude: 180, coverage: 0.72, density: 1.6, contrast: 1.35 });
  assert.deepEqual([aAtmo.fogDensity, aAtmo.fogHeightFalloff], [0.0025, 0.02]);
  assert.deepEqual(aAtmo.weather, { rain: 0.5, wetness: 0.8, puddleLevel: 0.6, rippleRate: 0 });
  const bad =
    'clouds { density = -1; }|clouds { contrast = -0.1; }|fog { height_falloff = -0.01; }|weather { ripple_rate = -1; }|weather { puddle_level = 1.2; }|fog_density = 0.002; fog { density = 0.002; }';
  for (const s of bad.split('|')) assert.throws(() => phys('bad_look', s));
  const w = new WetnessController();
  w.setWetness({ rainIntensity: 0.9, surfaceWetness: 0.9, puddleCoverage: 0.7, rippleRate: 0 });
  w.update(2);
  assert.deepEqual([w.getRippleRate(), w.getRippleTime()], [0, 0]);
  w.setWetness({ rainIntensity: 0, surfaceWetness: 0.8, puddleCoverage: 0.6 });
  assert.deepEqual([w.getState().surfaceWetness, w.getState().puddleCoverage], [0.8, 0.6]);
  // Retired fog_warm_mix / fog.warmMix rejected at authoring and wire boundaries, including 0.
  const cRes = (x: string, sun = 0.007, refraction = 0.004) =>
    resolved(
      'cw',
      'preset = m.C;',
      `export design Amber : planet_profile {
    radius_km = 3400; atmosphere_radius_km = 3470;
    rayleigh_per_km = (0.028, 0.013, 0.006); rayleigh_height_km = 8;
    mie_scattering_per_km = 0.003; mie_absorption_per_km = 0.001; mie_height_km = 1.2;
    ozone_absorption_per_km = (0, 0, 0); ozone_peak_km = 25; ozone_half_width_km = 15;
    sun_rgb = (1, 1, 1);
    sky_rgb = (1.3, 0.98, 0.6);
    moon_rgb = (1, 1, 1);
    night_zenith = (0.046, 0.021, 0.012);
    night_horizon = (0.078, 0.045, 0.023);
    moon_elevation_deg = 22;
    twilight_deg = 5;
    storm_attenuation = 0.8;
    sun_radius_rad = ${sun}; refraction_rad = ${refraction};
  }
  export design Cycle : world_timeline { keys = [{ id = solar_peak; duration = 21600s; interpolation = linear; emission = 0; daylight = true; elevation = 48deg; azimuth = 210deg; zenith = #3560a3; horizon = #d8e2ec; fog_color = #d8e2ec; fog_density = 0.0024; ambient = (0.88, 0.91, 0.96); weather_tint = (1, 1, 1); particle_tint = (1, 1, 1); sun_key = (1, 1.01, 1.04); sky_bounce = (0.36, 0.4, 0.46); ground_bounce = #7d8078; sun_lux = 100000; moon_lux = 0; sky_cd_m2 = 3800; ev100 = 14; min_ev100 = 8; max_ev100 = 16; }]; }
  export design C : look_preset { zenith = #1f3358; horizon = #9ec4de; sun_halo = #fff1c8; horizon_glow = 0.24; alpenglow = 0.35; mie_halo = 0.28; sun_key_r = 1.15; sun_key_g = 0.96; sun_key_b = 0.78; sun_elevation = 24deg; sun_azimuth = 140deg; sky_bounce_r = 0.32; sky_bounce_g = 0.38; sky_bounce_b = 0.54; ground_bounce = #4f636e; ambient_r = 0.8; ambient_g = 0.86; ambient_b = 1.02; fog_color = #b2cbd9; fog_density = 0; fog_height_falloff = 0.018;${x} cloud_altitude = 135; cloud_coverage = 0.28; exposure_ev = 0.05; planet = Amber; timeline = Cycle; block_light = #ffb86c; night_emissive_gain = 1.25; anchor_stage = solar_peak; }`,
    );
  const okLook = readResolvedLook(cRes(''));
  assert.deepEqual(okLook.fog, { color: '#b2cbd9', density: 0, heightFalloff: 0.018 });
  assert.equal(atmosphereFromLook(okLook).fogDensity, 0);
  const { planet } = atmosphereFromLook(okLook);
  const thinShell = { ...planet, radiusKm: 0.01, atmosphereRadiusKm: 0.23 };
  for (const ozonePeakKm of [0.21999998, 0.22]) {
    const profile = { ...thinShell, ozonePeakKm };
    assert.equal(readResolvedLook({ ...okLook, planet: profile }).planet.ozonePeakKm, ozonePeakKm);
  }
  const shell = (atmosphereRadiusKm: number) => ({
    ...planet,
    radiusKm: 0.03125,
    ozonePeakKm: 0.1,
    atmosphereRadiusKm,
  });
  assert.deepEqual(
    readResolvedLook({ ...okLook, planet: shell(0.23125002) }).planet,
    shell(0.23125002),
  );
  for (const field of ['sunRadiusRad', 'refractionRad'] as const) {
    const compile = (angle: number) =>
      field === 'sunRadiusRad' ? cRes('', angle) : cRes('', undefined, angle);
    const read = (angle: number) =>
      readResolvedLook({ ...okLook, planet: { ...planet, [field]: angle } });
    for (const load of [compile, read]) {
      assert.throws(() => load(1.57079632), new RegExp(field));
      assert.equal(load(1.5707963).planet[field], 1.5707963);
    }
  }
  assert.deepEqual(
    [planet.radiusKm, planet.mieExtinctionPerKm, planet.rayleighPerKm],
    [3400, 0.004, [0.028, 0.013, 0.006]],
  );
  for (const change of [
    shell(0.23124999),
    shell(0.23125),
    { radiusKm: 3470 },
    { mieExtinctionPerKm: 0 },
    { rayleighPerKm: [0, 0, -1] },
    { sunRadiusRad: 0 },
    { ...thinShell, ozonePeakKm: 0.22000002 },
    { mieHeightKm: 1e-50 },
  ])
    assert.throws(
      () => readResolvedLook({ ...okLook, planet: { ...planet, ...change } }),
      /planet/,
    );
  for (const v of ['0', '0.08']) {
    assert.throws(
      () => cRes(` fog_warm_mix = ${v};`),
      /expected look_preset field; got fog_warm_mix/,
    );
    assert.throws(
      () => readResolvedLook({ ...okLook, fog: { ...okLook.fog, warmMix: Number(v) } }),
      /look\.fog has unknown field 'warmMix'/,
    );
  }
  assert.throws(() => cRes(' fog_density = -0.1;'));
  // Real WebGL2 shader invariants: zero density, finite grazing paths, monotonic extinction & bounded steps.
  const cloudGlsl = WORLD_SKY_FRAGMENT_GLSL.slice(
    WORLD_SKY_FRAGMENT_GLSL.indexOf('// @ashfox:generated-start noise'),
    WORLD_SKY_FRAGMENT_GLSL.indexOf('\nvoid main()'),
  );
  const [probes] = await runWebgl2Probes([
    {
      label: 'cloud-volume-3208',
      glsl: cloudGlsl,
      main: probeSwitch([
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),vec3(0.0,0.4,0.92),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.6,0.0,1.0,220.0,0.0,vec2(0.92,0.39),7.5,3)',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),vec3(0.0,0.4,0.92),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.0,1.0,1.0,220.0,0.0,vec2(0.92,0.39),7.5,3)',
        'ashfoxEvalCloudVolume(64,12,vec3(0.0,10.0,0.0),normalize(vec3(0.0,0.015,1.0)),vec3(0.0,0.4,0.92),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.7,1.2,1.0,220.0,5.0,vec2(0.92,0.39),7.5,3)',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),normalize(vec3(0.2,0.45,0.87)),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.8,0.5,1.0,220.0,0.0,vec2(0.92,0.39),7.5,3)',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),normalize(vec3(0.2,0.45,0.87)),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.8,2.5,1.0,220.0,0.0,vec2(0.92,0.39),7.5,3)',
        'vec4(ashfoxCloudShellSpan(0.0,10.0,220.0,200.0),ashfoxCloudShellSpan(0.05,10.0,220.0,200.0))',
        'vec4(ashfoxCloudOpticalDepth(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.6,0.0,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudSunlight(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.6,0.0,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudSunlight(vec3(0.0),vec3(0.0,-0.2,0.98),220.0,0.9,2.0,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudSunlight(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.95,1.5,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4))',
        'vec4(ashfoxCloudWindOffset(10.0,vec2(1.0,0.0),10.0,200.0).x-ashfoxCloudWindOffset(0.0,vec2(1.0,0.0),10.0,200.0).x-100.0*ashfoxCloudInvScale(200.0),ashfoxCloudWindOffset(10.0,vec2(1.0,0.0),10.0,200.0).z,ashfoxCloudSunlight(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.95,1.5,0.5,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudSunlight(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.95,1.5,2.5,0.0,0.0,vec2(0.92,0.39),7.5,4))',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),normalize(vec3(0.0,0.5,0.86)),normalize(vec3(0.0,0.5,0.86)),vec3(1.0),vec3(0.45),vec3(0.1,0.2,0.4),0.98,6.0,1.5,180.0,0.0,vec2(0.92,0.39),7.5,3)',
        'vec4(ashfoxCloudDualHg(1.0,0.78,-0.32,0.68),ashfoxCloudDualHg(0.0,0.78,-0.32,0.68),ashfoxCloudDualHg(-1.0,0.78,-0.32,0.68),ashfoxCloudSunlight(vec3(0.0),normalize(vec3(0.0,0.5,0.86)),180.0,0.98,2.0,1.2,0.0,0.0,vec2(0.92,0.39),7.5,4)-1.0+0.39*(1.0-exp(-ashfoxCloudOpticalDepth(vec3(0.0),normalize(vec3(0.0,0.5,0.86)),180.0,0.98,2.0,1.2,0.0,0.0,vec2(0.92,0.39),7.5,4))))',
        'vec4(ashfoxEvalSunDisc(normalize(vec3(0.0,0.2079,0.9781)),normalize(vec3(0.0,0.2079,0.9781)),vec3(1.0),ashfoxSunDiscTerms(normalize(vec3(0.0,0.2079,0.9781)),0.36,3)).r,ashfoxEvalSunDisc(normalize(vec3(0.0,-0.05,0.9987)),normalize(vec3(0.0,0.05,0.9987)),vec3(1.0),ashfoxSunDiscTerms(normalize(vec3(0.0,0.05,0.9987)),0.36,3)).r,ashfoxEvalSunDisc(normalize(vec3(0.0,0.5299,0.848)),normalize(vec3(0.0,0.2079,0.9781)),vec3(1.0),ashfoxSunDiscTerms(normalize(vec3(0.0,0.2079,0.9781)),0.36,3)).r,ashfoxEvalSunDisc(normalize(vec3(0.0,0.2079,0.9781)),normalize(vec3(0.0,-0.1,0.995)),vec3(1.0),ashfoxSunDiscTerms(normalize(vec3(0.0,-0.1,0.995)),0.36,3)).r)',
        'ashfoxEvalCloudLayers(2,normalize(vec3(0.200,0.450,0.870)),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.8,1.5,1.2,185.0,0.0,3)',
        'ashfoxEvalCloudLayers(2,normalize(vec3(0.201,0.450,0.870)),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.8,1.5,1.2,185.0,0.0,3)',
        'ashfoxEvalCloudVolume(32,4,vec3(0.0),normalize(vec3(0.200,0.450,0.870)),vec3(0.0,0.5,0.86),vec3(1.0),vec3(0.5),vec3(0.1,0.3,0.7),0.8,1.5,1.2,185.0,0.0,vec2(0.9207,0.3902),7.5,3)',
        'ashfoxEvalCloudVolume(96,4,vec3(0.0,32.0,68.0),normalize(vec3(0.18,0.12,0.9763)),vec3(0.0,0.37,0.93),vec3(0.22,0.24,0.30),vec3(0.14,0.145,0.155),vec3(0.06,0.065,0.075),0.88,2.04,1.87,185.0,0.0,vec2(0.9207,0.3902),7.5,3)',
        'ashfoxEvalCloudVolume(128,4,vec3(0.0,32.0,68.0),normalize(vec3(0.18,0.12,0.9763)),vec3(0.0,0.37,0.93),vec3(0.22,0.24,0.30),vec3(0.14,0.145,0.155),vec3(0.06,0.065,0.075),0.88,2.04,1.87,185.0,0.0,vec2(0.9207,0.3902),7.5,3)',
        'ashfoxEvalCloudVolume(32,4,vec3(0.0,32.0,68.0),normalize(vec3(0.18,0.12,0.9763)),vec3(0.0,0.37,0.93),vec3(0.22,0.24,0.30),vec3(0.14,0.145,0.155),vec3(0.06,0.065,0.075),0.88,2.04,1.87,185.0,0.0,vec2(0.9207,0.3902),7.5,3)',
      ]),
      count: 17,
    },
  ]);
  const [
    zeroD,
    zeroC,
    grazing,
    thin,
    thick,
    spans,
    cOpt,
    cDrift,
    deepOpt,
    phaseSync,
    sunDisc,
    adjA,
    adjB,
    ref32,
    graz96,
    graz128,
    graz32,
  ] = probes!;
  assert.ok(
    sunDisc![0]! > 10 && sunDisc![1] === 0 && sunDisc![2] === 0 && sunDisc![3] === 0,
    `bounded solar disc & zero below-horizon/off-sun leak: ${sunDisc}`,
  );
  assert.deepEqual([...zeroD!], [0, 0, 0, 0]);
  assert.deepEqual([...zeroC!], [0, 0, 0, 0]);
  assert.ok(grazing!.every(Number.isFinite) && spans!.every((v) => Number.isFinite(v) && v >= 0));
  assert.ok(spans![1]! - spans![0]! <= 1800.1 && spans![3]! - spans![2]! <= 1800.1);
  assert.ok(thick![3]! >= thin![3]!, 'monotonic cloud opacity with density');
  assert.deepEqual([cOpt![0], cOpt![1], cOpt![2]], [0, 1, 1], 'zero od, zero density, night');
  assert.ok(cOpt![3]! >= 0.6 && cOpt![3]! <= 0.75, `a full shadow keeps most sun: ${cOpt![3]}`);
  assert.ok(cDrift![3]! <= cDrift![2]!, 'contrast');
  // The sun field holds its texels to the clouds, wherever the view is and however far they went.
  const grid = [
    [0, 0, 0],
    [37.3, -911.7, 0],
    [37.3, -911.7, 123.4],
  ].map(([x, z, travel]) => {
    const eye = new THREE.Vector3(x, 40, z);
    const sun = new THREE.Vector3(0.48, 0.6, 0.64);
    const at = computeCloudFieldWindow(eye, sun, 220, travel!, -travel!, new THREE.Vector4());
    assert.ok(Math.hypot(at.x - (x! + 144), at.y - (z! + 192)) < 8, 'the field follows the view');
    return [at.x + travel!, at.y - travel!].map((v) => Math.abs(Math.sin((v * Math.PI) / 8)));
  });
  assert.ok(Math.max(...grid.flat()) < 1e-9, `field texels are fixed to the clouds: ${grid}`);
  assert.ok(Math.abs(cDrift![0]!) < 1e-4 && Math.abs(cDrift![1]!) < 1e-4, 'aligned wind offset');
  // Toward the sun the march reads on until what is left of the disc is within the stop error.
  assert.ok(deepOpt!.every(Number.isFinite) && 1 - deepOpt![3]! <= 2e-5, 'opaque cloud alpha');
  assert.ok(phaseSync![0]! > phaseSync![2]! && phaseSync![2]! > phaseSync![1]!, 'dual-HG lobes');
  assert.ok(Math.abs(phaseSync![3]!) < 1e-5, 'cloud light follows the optical depth');
  assert.ok(
    adjA!.every((v, i) => Math.abs(v - adjB![i]!) < 0.02) &&
      Math.abs(adjA![3]! - ref32![3]!) < 0.04,
    `continuous jitter-free cloud integration: adj=${adjA} vs ${adjB}, ref32=${ref32}`,
  );
  assert.ok(
    graz96!.every((v, i) => Math.abs(v - graz128![i]!) < 0.015) &&
      graz96!.some((v, i) => Math.abs(v - graz32![i]!) > 0.0001),
    `grazing storm converges beyond 32 steps: g32=${graz32}, g96=${graz96}, g128=${graz128}`,
  );
  console.log(
    'sdkatmo: cross-engine parity + real WebGL2 atmosphere, PMREM & world intent verified',
  );
};

registerTest(run());
