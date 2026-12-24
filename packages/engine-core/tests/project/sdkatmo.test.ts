import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { environment } from '../../../library/sdk/spec/ambient';
import {
  checkWorldWeather,
  WORLD_WEATHER_RESPONSE_WIRE,
} from '../../../library/sdk/spec/ambientWire';
import { readResolvedLook } from '../../../library/sdk/spec/lookWire';
import { atmosphereFromLook } from '../../../library/sdk/spec/lookAtmosphere';
import { compileSunVisibilityIr } from '../../../library/sdk/spec/sunVisibility/index';
import { WetnessController } from '../../../library/sdk/spec/wetness';
import { readRegionalWorld } from '../../src/compiler/directory/regionalWorld';
import { resolveLook } from '../../src/compiler/look/resolve';
import { GOLDEN, NIGHT, NOON, baseAtmosphere } from '../support/worldatmo';
import {
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { WORLD_SKY_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
import { registerTest } from '../support/pending';
import { regionalFixture, REGIONAL_PAGE, regionalSource } from '../support/regionalworld';

const run = async (): Promise<void> => {
  const sdks = generateAllRuntimeSdks(['world.alpine']);
  const threeTs = sdks.three[0]!.content;
  assert.ok(sdks.bevy.some((f) => f.fileName === 'bevy/Cargo.toml'));

  // Real Chrome WebGL2: atmosphere lifecycle over the terrain of a streamed regional world,
  // evaluated on its own so that each evaluation has its own two minutes.
  const lifecycle = await runBrowserModule<{ readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    export async function run(p: any) {
      const { NIGHT, fixture } = p;
      const { fetchFn, transcoder } = await regionalPage(fixture);
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      const readFrame = (scene: THREE.Scene, cam: THREE.Camera) => {
        renderer.render(scene, cam);
        const px = new Uint8Array(32 * 32 * 4);
        gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < px.length; i += 4) { r += px[i]!; g += px[i + 1]!; b += px[i + 2]!; }
        return { px, mean: [r / 1024, g / 1024, b / 1024] as const };
      };
      const samePixels = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
      try {
        {
          // The world's own streamed terrain, taken under an atmosphere of the test's own.
          const runtime = createAshfoxRuntime({ scene: new THREE.Scene(), renderer, fetchFn });
          const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 4000);
          const loaded = await runtime.loadWorld('current.json', { camera: cam, transcoder, enableAtmosphere: false, lighting: { maxLights: 2 } });
          cam.position.set(48, 30, 60); cam.lookAt(0, 10, 0);
          await loaded.streamAround(cam);
          const scene = new THREE.Scene();
          const root = loaded.root;
          scene.add(root);
          let terrainMat: THREE.MeshStandardMaterial | undefined;
          // Every program compiles anew in this page: of the world only its ground is drawn.
          root.traverse((o) => {
            const mesh = o as THREE.Mesh;
            if (!mesh.isMesh || mesh.name.startsWith('ashfox')) return;
            const m = mesh.material as THREE.MeshStandardMaterial;
            if (m.name === 'world_voxel_terrain_pbr') terrainMat ??= m;
            else mesh.visible = false;
          });
          ok(terrainMat, 'streamed tiles have a terrain MeshStandardMaterial');
          const origBg = new THREE.Color('#123456'), origFog = new THREE.Fog('#abcdef', 1, 50), origEnv = new THREE.Texture();
          const origExp = renderer.toneMappingExposure;
          Object.assign(scene, { background: origBg, fog: origFog, environment: origEnv, environmentIntensity: 0.75 });
          const emptyScene = new THREE.Scene();
          const gotClear = new THREE.Color();
          const assertClear = (label: string, color: THREE.Color, alpha: number, wantPx: Uint8Array) => {
            renderer.getClearColor(gotClear);
            ok(Math.abs(gotClear.r - color.r) < 1e-6 && Math.abs(gotClear.g - color.g) < 1e-6 && Math.abs(gotClear.b - color.b) < 1e-6, label + ' clearColor #' + gotClear.getHexString() + ' != #' + color.getHexString());
            ok(Math.abs(renderer.getClearAlpha() - alpha) < 1e-6, label + ' clearAlpha ' + renderer.getClearAlpha() + ' != ' + alpha);
            ok(samePixels(readFrame(emptyScene, cam).px, wantPx), label + ' empty transparent clear pixels');
          };
          const clearA = new THREE.Color('#2a7f9c'), alphaA = 0.25;
          const clearB = new THREE.Color('#c43d2a'), alphaB = 0.4;
          const clearC = new THREE.Color('#4b2e83'), alphaC = 0.15;
          renderer.setClearColor(clearA, alphaA);
          const clearAPx = readFrame(emptyScene, cam).px;
          renderer.setClearColor(clearB, alphaB);
          const clearBPx = readFrame(emptyScene, cam).px;
          renderer.setClearColor(clearC, alphaC);
          const clearCPx = readFrame(emptyScene, cam).px;
          renderer.setClearColor(clearA, alphaA);
          renderer.shadowMap.enabled = true;
          const atmo = createAshfoxWorldAtmosphere(scene, renderer);
          atmo.attach(root, cam);
          assertClear('attach before enable', clearA, alphaA, clearAPx);
          eq(atmo.setEnabled(true), true, 'atmo enables');
          eq(atmo.setEnabled(true), true, 'atmo repeated enable');
          atmo.update(cam, 0.5);
          eq(scene.background, null, 'sky clears background');
          ok(scene.fog instanceof THREE.FogExp2 && scene.fog !== origFog, 'fog replaced');
          ok(atmo.getWaterEnv().aerial!.uAerialFogDensity.value > 0, 'aerial density > 0');
          eq(terrainMat!.defines?.USE_CSM, 1, 'CSM enabled on streamed terrain');
          const day1 = readFrame(scene, cam);
          const day2 = readFrame(scene, cam);
          ok(samePixels(day1.px, day2.px), 'deterministic sky+terrain frames');
          atmo.setStage(NIGHT, { bake: true });
          atmo.update(cam, 0.5);
          const nightFrame = readFrame(scene, cam);
          const dayLuma = day1.mean[0] + day1.mean[1] + day1.mean[2];
          const nightLuma = nightFrame.mean[0] + nightFrame.mean[1] + nightFrame.mean[2];
          ok(dayLuma > nightLuma + 40, 'golden day frame brighter than night: ' + dayLuma + ' vs ' + nightLuma);
          atmo.setEnabled(false);
          eq(scene.background, origBg, 'bg'); eq(scene.fog, origFog, 'fog');
          eq(scene.environment, origEnv, 'env'); eq(scene.environmentIntensity, 0.75, 'envI');
          eq(renderer.toneMappingExposure, origExp, 'exposure');
          assertClear('disable', clearA, alphaA, clearAPx);
          renderer.setClearColor(clearB, alphaB);
          atmo.setEnabled(false);
          assertClear('repeated disable no-op', clearB, alphaB, clearBPx);
          atmo.setEnabled(true);
          atmo.setEnabled(true);
          atmo.detach();
          assertClear('detach', clearB, alphaB, clearBPx);
          renderer.setClearColor(clearC, alphaC);
          atmo.attach(root, cam);
          atmo.setEnabled(true);
          atmo.dispose();
          eq(scene.background, origBg, 'bg dispose'); eq(scene.fog, origFog, 'fog dispose');
          eq(renderer.toneMappingExposure, origExp, 'exposure dispose');
          assertClear('dispose', clearC, alphaC, clearCPx);
          renderer.setClearColor(0x000000, 1);

          renderer.shadowMap.enabled = false;
          const noShadow = createAshfoxWorldAtmosphere(scene, renderer);
          noShadow.attach(root, cam);
          const sun = scene.getObjectByName('ashfoxWorldSunLight') as THREE.DirectionalLight | undefined;
          ok(sun?.isDirectionalLight && !sun.castShadow && sun.intensity > 0, 'unshadowed sun');
          noShadow.dispose();
          eq(scene.getObjectByName('ashfoxWorldSunLight'), undefined, 'unshadowed sun disposed');
          loaded.dispose(); runtime.dispose(); origEnv.dispose();
        }
        return { glErr: gl.getError() };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    { NIGHT, fixture: await regionalFixture() },
  );
  assert.equal(lifecycle.glErr, 0, 'zero WebGL2 errors over the streamed terrain');
  // Real GPU PMREM bake invalidation, fog mix, canopy visibility & rigged camera pose.
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    export async function run(p: any) {
      const { GOLDEN, NIGHT, NOON, atmosphere } = p;
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      try {
        // 2b. Night fill scaling across shadowed/unshadowed & nightFillRatio.
        const readFill = (s: THREE.Scene, n: number) => {
          const hemi = s.getObjectByName('ashfoxWorldSkyFill') as THREE.HemisphereLight;
          const keys: number[] = [];
          s.traverse((o) => { if ((o as THREE.DirectionalLight).isDirectionalLight) keys.push((o as THREE.DirectionalLight).intensity); });
          eq(keys.length, n, 'directional key count');
          return { hemi: hemi.intensity, keys, env: s.environmentIntensity };
        };
        for (const shadowed of [true, false]) {
          for (const ratio of [WORLD_ATMO_TUNING.nightFillRatio, 0]) {
            renderer.shadowMap.enabled = shadowed;
            const scene = new THREE.Scene();
            const root = new THREE.Group();
            root.userData.worldMeta = { size: 64, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] } };
            scene.add(root);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer, { tuning: { ...WORLD_ATMO_TUNING, nightFillRatio: ratio } });
            atmo.attach(root, new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000));
            eq(atmo.setEnabled(true), true, 'nightFill enable');
            const count = shadowed ? LOOK_QUALITY_TIERS.balanced.csmCascades : 1;
            const day = readFill(scene, count);
            ok(day.hemi > 0 && day.keys.every((k) => k > 0), 'day fill > 0');
            atmo.setStage(NIGHT);
            const night = readFill(scene, count);
            ok(night.hemi <= day.hemi * ratio && night.keys.every((k, i) => k <= day.keys[i]! * ratio), 'night within ratio');
            ok(Math.abs(night.env - day.env * (night.keys[0]! / day.keys[0]!)) < 1e-6, 'night env follows sun');
            if (ratio > 0) ok(night.hemi > 0 && night.keys.every((k) => k > 0), 'nonzero night fill');
            eq(atmo.resetStage(), true, 'resetStage');
            ok(Math.abs(readFill(scene, count).hemi - day.hemi) < 1e-6, 'reset restores hemi');
            atmo.dispose();
          }
        }

        // 2c. Cloud layers per tier + real GPU PMREM bake identity & invalidation.
        for (const [quality, layers] of [['mobile', 1], ['balanced', 2], ['high', 2], ['ultra', 3]] as const) {
          const scene = new THREE.Scene();
          const atmo = createAshfoxWorldAtmosphere(scene, undefined, { quality });
          eq(((scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms.uCloudLayers?.value, layers, quality);
          atmo.dispose();
        }
        {
          renderer.shadowMap.enabled = false;
          const scene = new THREE.Scene();
          const root = new THREE.Group();
          root.userData.worldMeta = { size: 64, seaLevel: 12, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] }, atmosphere };
          const mist = resolveWorldAtmoStage(root.userData.worldMeta.worldState, 'noon', WORLD_ATMO_TUNING, atmosphere);
          eq(mist.valleyMistAltitude, 18, 'valleyMistAltitude');
          ok(Math.abs(mist.valleyMistDensity - 0.28 * WORLD_ATMO_TUNING.valleyMistExtinctionScale) < 1e-9, 'valleyMistDensity');
          scene.add(root);
          const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
          const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: 'ultra' });
          atmo.attach(root, cam);
          atmo.setEnabled(true);
          const u = ((scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
          eq(u.uCloudLayers?.value, 3, 'ultra'); eq(u.uCloudCover?.value, 0.58, 'cover');
          eq(u.uCloudAltitude?.value, 340, 'alt'); eq(u.uMieHalo?.value, 0.42, 'mie'); eq(u.uAlpenglow?.value, 0.75, 'alpen');
          const env1 = scene.environment;
          ok(env1 instanceof THREE.Texture, 'PMREM baked');
          const lut1 = u.uSkyLut?.value;
          ok(lut1 instanceof THREE.Texture, 'sky LUT baked');
          const skySun = atmo.getSunColor().multiplyScalar(computeWorldStageParams(mist, 1, false).skySunScale);
          eq(u.uSunColor!.value.getHexString(), skySun.getHexString(), 'the sky takes the key sun colour');
          atmo.update(cam, 0.016); atmo.update(cam, 0.016);
          eq(scene.environment, env1, 'no per-frame rebake');
          eq(u.uSkyLut?.value, lut1, 'no per-frame sky LUT rebake');
          atmo.setStage(NIGHT, { bake: true });
          const env2 = scene.environment;
          ok(env2 instanceof THREE.Texture && env2 !== env1, 'stage change rebakes');
          eq(u.uSkyLut?.value, lut1, 'sky LUT reuses render target texture');
          atmo.setStage(NIGHT, { bake: true });
          eq(scene.environment, env2, 'same stage skips rebake');
          const palette = { ...NIGHT, skyColor: '#223344', horizonColor: '#445566', fogColor: '#667788' };
          atmo.setStage(palette, { bake: true });
          const env3 = scene.environment;
          ok(env3 instanceof THREE.Texture && env3 !== env2, 'palette change rebakes');
          atmo.setStage(palette, { bake: true, weatherMultiplier: 2 });
          eq(scene.environment, env3, 'weatherMultiplier skips sky rebake');
          atmosphere.clouds.altitude = 500;
          atmo.setStage(palette, { bake: true });
          ok(scene.environment instanceof THREE.Texture && scene.environment !== env3, 'cloud altitude rebakes');
          atmo.dispose();
        }

        // A moving day takes effect whole once its sky table's row has arrived; a still takes it at once.
        {
          const make = () => {
            const scene = new THREE.Scene(), root = new THREE.Group(), cam = new THREE.PerspectiveCamera();
            root.userData.worldMeta = { size: 64, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] }, atmosphere };
            scene.add(root);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer);
            atmo.attach(root, cam); atmo.setEnabled(true);
            const sky = (scene.getObjectByName('ashfoxWorldSky') as any).material.uniforms;
            const state = () => JSON.stringify([sky.uSunDir.value, atmo.getSunColor(), atmo.getWaterEnv().aerial!.uAerialHorizonBase.value]);
            return { atmo, cam, state };
          };
          const world = make(), still = make(), before = world.state();
          const moved = { ...NOON, sunElevationDeg: 8 };
          gl.getError();
          world.atmo.setStage(moved); still.atmo.setStage(moved);
          eq(world.state(), before, 'sun, sky and fog hold while the row is under way');
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
          eq(gl.getError(), gl.NO_ERROR, 'the host reads pixels meanwhile');
          still.atmo.updateStill(still.cam);
          let took = false;
          for (let i = 0; i < 500 && !took; i += 1) { await new Promise((r) => setTimeout(r, 4)); took = world.atmo.update(world.cam, 0); }
          ok(took && still.state() !== before, 'the moved sky took effect');
          eq(world.state(), still.state(), 'the same sky with and without frames');
          world.atmo.setStage(NIGHT);
          ok(world.state() !== still.state(), 'another stage reads at once');
          world.atmo.dispose(); still.atmo.dispose();
        }

        // 2f. Canopy visibility is captured once per interval and restored on disable, release, detach, or dispose.
        {
          const mk = (visible = true) => {
            const mat = new THREE.MeshBasicMaterial({ name: 'world_canopy' });
            const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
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
          for (const [tier, maxWithoutGi] of [['high', 14], ['ultra', 15]] as const) {
            const s = new THREE.Scene(), r = new THREE.Group(), c = new THREE.PerspectiveCamera(56, 1, 0.25, 400);
            c.position.set(6, 6, 6); c.lookAt(0, 0, 0); s.environment = env;
            const mat = new THREE.MeshStandardMaterial({ name: 'showcase_heavy_atlas_opaque', map: t, normalMap: t, roughnessMap: t, metalnessMap: t, aoMap: t, emissiveMap: t });
            const m = new THREE.Mesh(geo, mat); m.receiveShadow = true; r.add(m); s.add(r);
            for (let i = 0; i < 2; i++) { const pl = new THREE.PointLight(0xffaa55, 4, 20); pl.castShadow = true; pl.position.set(i * 2 - 1, 3, 2); s.add(pl); }
            const a = createAshfoxWorldAtmosphere(s, renderer, { quality: tier });
            a.attach(r, c); a.setEnabled(true); a.update(c, 0.1);
            renderer.shadowMap.enabled = true; renderer.render(s, c);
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
        // V1 (#3345) & C3 (#3376): calibrated clear-day direct/sky balance, twilight hemi, storm & sunset continuity.
        {
          const nP = computeWorldStageParams(resolveWorldAtmoStage({ defaultStage: 'noon', timeStages: [NOON] }, 'noon', WORLD_ATMO_TUNING), 1, false);
          const gP = computeWorldStageParams(resolveWorldAtmoStage({ defaultStage: 'golden_hour', timeStages: [GOLDEN] }, 'golden_hour', WORLD_ATMO_TUNING), 1, false);
          const el48 = Math.sin(48 * Math.PI / 180);
          const keyDir = nP.sun.sunIntensity * el48;
          ok(keyDir / nP.hemiIntensity > 5.0 && keyDir / nP.hemiIntensity < 7.5, 'noon direct/hemi leaves room for IBL within 4-5:1: ' + (keyDir / nP.hemiIntensity));
          ok(gP.hemiIntensity <= nP.hemiIntensity * 1.15 && gP.sun.sunIntensity > 0, 'golden hemi bounded vs noon: ' + gP.hemiIntensity + ' vs ' + nP.hemiIntensity);
          const s0 = nightStormHorizonLuma(0, 0), s5 = nightStormHorizonLuma(0.5, 0), s1 = nightStormHorizonLuma(1, 0);
          ok(s0 < s5 && s5 < s1 && Number.isFinite(s1) && s0 < 0.02, 'night storm mist monotonic: ' + [s0, s5, s1]);
        }
        return { ok: true, glErr: gl.getError() };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    {
      GOLDEN,
      NIGHT,
      NOON,
      atmosphere: baseAtmosphere({
        alpenglow: 0.75,
        mieHalo: 0.42,
        clouds: { coverage: 0.58, altitude: 340, density: 1.8, contrast: 1.4 },
        valleyMist: { altitude: 18, density: 0.28 },
        weather: { rain: 0.6, wetness: 0.8, puddleLevel: 0.5, rippleRate: 2.4 },
      }),
    },
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmo');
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
  const z = { wetness: 0, cloud: 0, impact: null };
  const chk = (r: Record<string, unknown>) =>
    checkWorldWeather({ weatherPresets: [{ preset: 'w', precipKind: 'none', response: r }] });
  chk({ ...z, rain: 0, puddleLevel: 0, rippleRate: 0 });
  for (const k of ['extra', 'rippleRate', 'puddleLevel'] as const)
    assert.throws(() => chk({ ...z, [k]: k === 'puddleLevel' ? 1.5 : k === 'extra' ? 1 : -1 }));
  // Retired fog_warm_mix / fog.warmMix rejected at authoring and wire boundaries, including 0.
  const cRes = (x: string) =>
    resolved(
      'cw',
      'preset = m.C;',
      `export design C : look_preset { zenith = #1f3358; horizon = #9ec4de; sun_halo = #fff1c8; horizon_glow = 0.24; alpenglow = 0.35; mie_halo = 0.28; sun_key_r = 1.15; sun_key_g = 0.96; sun_key_b = 0.78; sun_elevation = 24deg; sun_azimuth = 140deg; sky_bounce_r = 0.32; sky_bounce_g = 0.38; sky_bounce_b = 0.54; ground_bounce = #4f636e; ambient_r = 0.8; ambient_g = 0.86; ambient_b = 1.02; fog_color = #b2cbd9; fog_density = 0; fog_height_falloff = 0.018;${x} cloud_altitude = 135; cloud_coverage = 0.28; exposure_ev = 0.05; block_light = #ffb86c; night_emissive_gain = 1.25; anchor_stage = noon; }`,
    );
  const okLook = readResolvedLook(cRes(''));
  assert.deepEqual(okLook.fog, { color: '#b2cbd9', density: 0, heightFalloff: 0.018 });
  assert.equal(atmosphereFromLook(okLook).fogDensity, 0);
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
        'vec4(ashfoxCloudOpticalDepth(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.6,0.0,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudTransmittance(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.6,0.0,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudTransmittance(vec3(0.0),vec3(0.0,-0.2,0.98),220.0,0.9,2.0,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudTransmittance(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.95,1.5,1.0,0.0,0.0,vec2(0.92,0.39),7.5,4))',
        'vec4(ashfoxCloudWindOffset(10.0,vec2(1.0,0.0),10.0,200.0).x-ashfoxCloudWindOffset(0.0,vec2(1.0,0.0),10.0,200.0).x-100.0*ashfoxCloudInvScale(200.0),ashfoxCloudWindOffset(10.0,vec2(1.0,0.0),10.0,200.0).z,ashfoxCloudTransmittance(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.95,1.5,0.5,0.0,0.0,vec2(0.92,0.39),7.5,4),ashfoxCloudTransmittance(vec3(0.0),vec3(0.0,0.6,0.8),220.0,0.95,1.5,2.5,0.0,0.0,vec2(0.92,0.39),7.5,4))',
        'ashfoxEvalCloudVolume(26,4,vec3(0.0),normalize(vec3(0.0,0.5,0.86)),normalize(vec3(0.0,0.5,0.86)),vec3(1.0),vec3(0.45),vec3(0.1,0.2,0.4),0.98,6.0,1.5,180.0,0.0,vec2(0.92,0.39),7.5,3)',
        'vec4(ashfoxCloudDualHg(1.0,0.78,-0.32,0.68),ashfoxCloudDualHg(0.0,0.78,-0.32,0.68),ashfoxCloudDualHg(-1.0,0.78,-0.32,0.68),ashfoxCloudTransmittance(vec3(0.0),normalize(vec3(0.0,0.5,0.86)),180.0,0.98,2.0,1.2,0.0,0.0,vec2(0.92,0.39),7.5,4)-exp(-ashfoxCloudOpticalDepth(vec3(0.0),normalize(vec3(0.0,0.5,0.86)),180.0,0.98,2.0,1.2,0.0,0.0,vec2(0.92,0.39),7.5,4)))',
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
  assert.ok(cOpt![3]! >= 0 && cOpt![3]! < 1 && cDrift![3]! <= cDrift![2]!, 'bounded & contrast');
  assert.ok(Math.abs(cDrift![0]!) < 1e-4 && Math.abs(cDrift![1]!) < 1e-4, 'aligned wind offset');
  // Toward the sun the march reads on until what is left of the disc is within the stop error.
  assert.ok(deepOpt!.every(Number.isFinite) && 1 - deepOpt![3]! <= 2e-5, 'opaque cloud alpha');
  assert.ok(phaseSync![0]! > phaseSync![2]! && phaseSync![2]! > phaseSync![1]!, 'dual-HG lobes');
  assert.ok(Math.abs(phaseSync![3]!) < 1e-5, 'transmittance shares optical depth sigma');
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
  assert.ok(
    !/52\.9829189|jitterSeed|uCloudLayers\s*>=/.test(WORLD_SKY_FRAGMENT_GLSL) &&
      !cloudGlsl.includes('gl_FragCoord'),
    'legacy correlated cloud jitter and tier fallback paths removed',
  );
  assert.equal(
    compileSunVisibilityIr({ ...baseAtmosphere(), fogDensity: 0 }, undefined, 'high').config
      .shaftExtinction,
    0,
    'zero fog drives zero shaft extinction',
  );
  console.log(
    'sdkatmo: cross-engine parity + real WebGL2 atmosphere, PMREM & world intent verified',
  );
};

registerTest(run());
