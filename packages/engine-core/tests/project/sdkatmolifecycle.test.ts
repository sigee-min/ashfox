import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import {
  ATMO_PROBE_WORLD_SOURCE,
  GOLDEN,
  NIGHT,
  NOON,
  compileWorldBundlePayload,
  testCamera,
} from '../support/worldatmo';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.alpine']).three[0]!.content;
  const compiled = compileWorldBundlePayload('atmo_probe', ATMO_PROBE_WORLD_SOURCE, false);
  // Real Chrome WebGL2: compiled world GLB runtime intent, load failure propagation, remount & GPU teardown.
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { MeshoptDecoder } from 'meshoptimizer';
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    export async function run(p: any) {
      const { GOLDEN, NIGHT, NOON, compiled, cams } = p;
      await MeshoptDecoder.ready;
      const gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      const horizonUrl = b64Blob(compiled.horizonB64, 'model/gltf-binary');
      const worldManifest = {
        ...compiled.manifest,
        horizonFile: horizonUrl,
        chunks: [],
        worldState: { ...compiled.manifest.worldState, defaultStage: 'noon', timeStages: [NOON, GOLDEN, NIGHT], weatherPresets: [] },
      };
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
        // Warm Three.js's single renderer-lifetime internal texture before leak baselines.
        {
          const warmScene = new THREE.Scene();
          const warmMesh = new THREE.Mesh(
            new THREE.BoxGeometry(1, 1, 1),
            new THREE.MeshStandardMaterial(),
          );
          warmScene.add(warmMesh);
          renderer.render(warmScene, new THREE.PerspectiveCamera(45, 1, 0.1, 10));
          warmMesh.geometry.dispose();
          warmMesh.material.dispose();
        }

        // 2d. Compiled world GLB runtime intent, load failure propagation, remount & GPU teardown.
        {
          renderer.shadowMap.enabled = false;
          const baseTex = renderer.info.memory.textures;
          const baseGeo = renderer.info.memory.geometries;
          const rtScene = new THREE.Scene();
          const rt = createAshfoxRuntime({
            scene: rtScene, loader: gltfLoader, renderer, manifest: { name: 'test', assets: [] },
          });
          let loadFailed = false;
          try {
            await rt.loadWorld('broken_world', {
              manifest: { ...worldManifest, horizonFile: 'data:application/octet-stream;base64,bm90LWdsYg==' },
              streamSidecars: false,
            });
          } catch { loadFailed = true; }
          ok(loadFailed, 'corrupt world GLB failure propagates');
          eq(rtScene.children.length, 0, 'failed world load leaves empty scene');

          const lens = new THREE.PerspectiveCamera();
          const unattached = await rt.loadWorld('atmo_probe', { camera: lens, manifest: worldManifest, enableAtmosphere: false, streamSidecars: false });
          eq(unattached.atmosphere, undefined, 'unattached');
          for (const camSpec of cams) { unattached.setCamera(camSpec); eq(lens.fov, camSpec.fov, 'fov'); }
          for (const tier of ['mobile', 'high', 'mobile'] as const) {
            unattached.setQuality(tier);
            eq(unattached.atmosphere, undefined, 'no atmo');
            const lights = rtScene.getObjectsByProperty('isPointLight', true);
            eq(lights.length, 0, 'point lights fixed at min(budget, totalLights)=0');
            unattached.setQuality(tier);
            eq(rtScene.getObjectsByProperty('isPointLight', true).length, 0, 'stays zero lights');
          }
          let threw = false;
          try { unattached.setQuality('constructor' as never); } catch (e) { threw = /Invalid quality/.test(String(e)); }
          ok(threw, 'rejects invalid quality');
          unattached.dispose(); unattached.setQuality('high'); unattached.dispose();
          eq(rtScene.children.length, 0, 'dispose empties scene');

          const attached = await rt.loadWorld('atmo_probe', { camera: lens, manifest: worldManifest, quality: 'high', streamSidecars: false });
          lens.position.set(0, 18, 36); lens.lookAt(0, 6, 0);
          attached.update(0.016, lens);
          const f1 = readFrame(rtScene, lens);
          for (const [tier, atmoOn] of [['high', true], ['mobile', true], ['high', false], ['mobile', false]] as const) {
            attached.atmosphere!.setEnabled(atmoOn);
            attached.setQuality(tier);
            eq(attached.atmosphere?.isAttached(), true, 'attached');
            eq(attached.atmosphere?.isActive(), atmoOn, 'atmoOn');
            let waterMeshes = 0;
            rtScene.traverse((o) => {
              const m = o as THREE.Mesh;
              if (!m.isMesh || !(m.material instanceof THREE.ShaderMaterial) || !m.material.uniforms?.uWaterCausticOctaves) return;
              waterMeshes += 1;
              const u = m.material.uniforms;
              ok(u.uRippleMap?.value instanceof THREE.Texture, 'compiled water rippleMap');
              eq(u.uHasRippleMap?.value, 1, 'hasRipple');
              eq(u.uWaterCausticOctaves?.value, LOOK_QUALITY_TIERS[tier].waterCausticOctaves, 'caustics');
            });
            ok(waterMeshes > 0, 'compiled world water bound');
          }
          attached.atmosphere!.detach();
          attached.setQuality('high');
          eq(attached.atmosphere, undefined, 'detached');
          attached.dispose();

          // Remount after dispose reproduces identical frame & tears down cleanly.
          const remounted = await rt.loadWorld('atmo_probe', { camera: lens, manifest: worldManifest, quality: 'high', streamSidecars: false });
          remounted.update(0.016, lens);
          const f2 = readFrame(rtScene, lens);
          ok(samePixels(f1.px, f2.px), 'remounted world renders deterministic frame');
          remounted.dispose();
          rt.dispose();
          eq(rtScene.children.length, 0, 'remount dispose empties scene');
          eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked textures');
          eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked geometries');
        }

        // 2e. Single-pass fogHorizonMix across attach, setStage, resetStage & update.
        {
          renderer.shadowMap.enabled = false;
          const baseTex = renderer.info.memory.textures;
          const baseGeo = renderer.info.memory.geometries;
          const fogCases = [
            { label: 'unequal', fogColor: '#204060', horizonColor: '#e0d0c0', mix: 0.32, expectedHex: '#5d6e7f' },
            { label: 'equal', fogColor: '#cfe4f7', horizonColor: '#cfe4f7', mix: 0.32, expectedHex: '#cfe4f7' },
          ];
          const mixHex = (a: string, b: string, t: number) => {
            const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
            const [pa, pb] = [p(a), p(b)];
            return (
              '#' +
              [0, 1, 2]
                .map((i) => Math.round(pa[i]! + (pb[i]! - pa[i]!) * t).toString(16).padStart(2, '0'))
                .join('')
            );
          };
          const sameColor = (a: THREE.Color, b: THREE.Color) =>
            Math.abs(a.r - b.r) < 1e-6 && Math.abs(a.g - b.g) < 1e-6 && Math.abs(a.b - b.b) < 1e-6;
          for (const tc of fogCases) {
            const rawStage = { ...NOON, fogColor: tc.fogColor, horizonColor: tc.horizonColor };
            const expectedHex = mixHex(tc.fogColor, tc.horizonColor, tc.mix);
            eq(expectedHex, tc.expectedHex, tc.label + ' single-mix hex');
            const expected = new THREE.Color(expectedHex);
            const altExpected = new THREE.Color(mixHex(NIGHT.fogColor, NIGHT.horizonColor, tc.mix));
            const scene = new THREE.Scene();
            const root = new THREE.Group();
            root.userData.worldMeta = {
              size: 64,
              worldState: { defaultStage: 'noon', timeStages: [rawStage, NIGHT] },
            };
            scene.add(root);
            const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer, {
              tuning: { ...WORLD_ATMO_TUNING, fogHorizonMix: tc.mix },
            });
            const clearOut = new THREE.Color();
            const skyU = (
              (scene.getObjectByName('ashfoxWorldSky') as THREE.Mesh).material as THREE.ShaderMaterial
            ).uniforms;
            const check = (step: string, want: THREE.Color) => {
              const fog = scene.fog as THREE.FogExp2;
              ok(fog instanceof THREE.FogExp2, tc.label + ' ' + step + ' fog');
              renderer.getClearColor(clearOut);
              ok(
                sameColor(fog.color, want),
                tc.label + ' ' + step + ' fog=#' + fog.color.getHexString() + ' want=#' + want.getHexString(),
              );
              ok(
                sameColor(clearOut, want),
                tc.label + ' ' + step + ' clear=#' + clearOut.getHexString() + ' want=#' + want.getHexString(),
              );
              ok(sameColor(skyU.uHaze!.value as THREE.Color, want), tc.label + ' ' + step + ' uHaze');
              ok(sameColor(fog.color, clearOut), tc.label + ' ' + step + ' fog===clear');
            };
            atmo.attach(root, cam);
            eq(atmo.setEnabled(true), true, tc.label + ' enable');
            check('attach', expected);
            atmo.update(cam, 0.016);
            check('attach+update', expected);
            atmo.setStage(NIGHT, { bake: true });
            const nightFog = scene.fog as THREE.FogExp2;
            const nightClear = new THREE.Color();
            renderer.getClearColor(nightClear);
            ok(nightFog instanceof THREE.FogExp2 && sameColor(nightFog.color, nightClear), tc.label + ' night fog===clear');
            ok(
              nightFog.color.r + nightFog.color.g + nightFog.color.b <
                altExpected.r + altExpected.g + altExpected.b,
              tc.label + ' night fog stays deeper than unattenuated haze',
            );
            atmo.setStage(rawStage, { bake: true });
            check('setStage(raw)', expected);
            atmo.update(cam, 0.016);
            check('setStage(raw)+update', expected);
            atmo.setStage(NIGHT, { bake: true });
            eq(atmo.resetStage(), true, tc.label + ' reset1');
            check('reset1', expected);
            atmo.update(cam, 0.016);
            check('reset1+update', expected);
            eq(atmo.resetStage(), true, tc.label + ' reset2');
            check('reset2', expected);
            atmo.dispose();
            eq(scene.fog, null, tc.label + ' dispose clears fog');
            eq(scene.children.length, 1, tc.label + ' dispose leaves only root');
          }
          eq(renderer.info.memory.textures - baseTex, 0, 'fog case zero leaked textures');
          eq(renderer.info.memory.geometries - baseGeo, 0, 'fog case zero leaked geometries');
        }
        return { ok: true, glErr: gl.getError() };
      } finally {
        URL.revokeObjectURL(horizonUrl);
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    {
      GOLDEN,
      NIGHT,
      NOON,
      compiled,
      cams: [testCamera(0, { fov: 33 }).camera, testCamera(0, { fov: 70 }).camera],
    },
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmolifecycle');
  console.log(
    'sdkatmolifecycle: real WebGL2 compiled GLB load failure, mount, remount & GPU teardown verified',
  );
};

registerTest(run());
