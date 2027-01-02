import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { NIGHT, UNREAD } from '../../../sdk/tests/support/worldatmo';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../../../sdk/tests/support/regionalworld';

/** Atmosphere lifecycle over the terrain of a streamed regional world, in real Chrome WebGL2. */
const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.alpine']).three[0]!.content;
  const lifecycle = await runBrowserModule<{ readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    ${UNREAD}
    export async function run(p: any) {
      const { NIGHT, fixture } = p;
      const { fetchFn, transcoder } = await regionalPage(fixture);
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext(), unread = unreadDraws(renderer);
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
          // No world frame is read after nightFrame; skip shading the remaining detach/dispose bakes.
          unread(/^/);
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
  console.log('sdkatmoterrain: atmosphere lifecycle over streamed regional terrain verified');
};

registerTest(run());
