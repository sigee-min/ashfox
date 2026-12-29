import assert from 'node:assert/strict';
import { generateRuntimeSdk } from '../../src';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { NIGHT, NOON, baseAtmosphere } from '../../../sdk/tests/support/worldatmo';
import { registerTest } from '../support/pending';

const run = async () => {
  const threeTs = generateRuntimeSdk('three', ['world.alpine'])[0]!.content;
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    export async function run(p: any) {
      const { NIGHT, NOON, atmosphere } = p;
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      // Exercise all six faces and every PMREM texel at a small WebGL2 fixture size.
      const capture = THREE.CubeCamera.prototype.update;
      THREE.CubeCamera.prototype.update = function (drawing, scene) {
        const target = this.renderTarget;
        target.setSize(128, 128);
        for (const face of target.texture.image) face.width = face.height = target.height;
        capture.call(this, drawing, scene);
      };
      try {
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
          const wet = scene.environment;
          ok(wet !== env3, 'weather reaches reflections');
          atmosphere.clouds.altitude = 500;
          atmo.setStage(palette, { bake: true });
          ok(scene.environment instanceof THREE.Texture && scene.environment !== wet, 'cloud altitude rebakes');
          atmo.dispose();
        }

        {
          const make = () => {
            const scene = new THREE.Scene(), root = new THREE.Group(), cam = new THREE.PerspectiveCamera();
            root.userData.worldMeta = { size: 64, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] }, atmosphere };
            scene.add(root);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer);
            atmo.attach(root, cam); atmo.setEnabled(true);
            const sky = (scene.getObjectByName('ashfoxWorldSky') as any).material.uniforms;
            const state = () => JSON.stringify([sky.uSunDir.value, atmo.getSunColor(), atmo.getWaterEnv().aerial!.uAerialHorizonBase.value]);
            return { atmo, cam, state, scene, sky };
          };
          // A moving day takes effect whole once its sky table's row has arrived; a still takes it at once.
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
          // Only the sky table moved. Both independent noon probes are still at the origin.
          world.atmo.setStage(NOON); still.atmo.setStage(NOON); still.atmo.updateStill(still.cam);
          let night;
          for (const [view, order] of [[world, [-8000, 8000]], [still, [8000, -8000]]] as const) {
            const { scene, sky, cam, atmo } = view;
            const eye = sky.uCloudCamPos.value;
            const live = () => ok(sky.uCloudCamPos.value === eye && eye.equals(cam.position), 'live cloud eye');
            ok(sky.uCloudSteps.value > 0 && sky.uCloudCover.value > 0 && sky.uCloudDensity.value > 0, 'active clouds');
            const reflection = () => {
              const target = scene.environment!.renderTarget!;
              const pixels = new Uint16Array(target.width * target.height * 4);
              renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, pixels);
              return pixels;
            };
            const clean = reflection();
            ok(clean.some((v, i) => i % 4 === 0 && v !== clean[0]), 'nonuniform probe radiance');
            for (const x of order) {
              const previous = scene.environment;
              cam.position.set(x, 40, -x);
              atmo.update(cam, 0);
              eq(scene.environment, previous, 'moving the viewer reuses the probe');
              atmo.rebake();
              live();
              ok(scene.environment !== previous, 'forced bake');
              const moved = reflection();
              ok(clean.every((v, i) => v === moved[i]), 'reflection independent of viewer at ' + x);
            }
            atmo.setStage(NIGHT, { bake: true });
            live();
            const staged = reflection();
            if (night) ok(night.every((v, i) => v === staged[i]), 'stage bake independent of viewer');
            night = staged;
            const pmrem = THREE.PMREMGenerator.prototype, fromCube = pmrem.fromCubemap;
            const fault = new Error('cube failure');
            pmrem.fromCubemap = () => { throw fault; };
            try { atmo.rebake(); throw new Error('expected cube failure'); }
            catch (e) { if (e !== fault) throw e; }
            finally { pmrem.fromCubemap = fromCube; }
            live();
            atmo.dispose();
          }
        }

        return { ok: true, glErr: gl.getError() };
      } finally {
        THREE.CubeCamera.prototype.update = capture;
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    {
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
};
registerTest(run());
