import assert from 'node:assert/strict';
import { generateRuntimeSdk } from '../../src';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { GOLDEN, NIGHT, NOON, baseAtmosphere } from '../../../sdk/tests/support/worldatmo';
import { registerTest } from '../support/pending';

const run = async () => {
  const threeTs = generateRuntimeSdk('three', ['world.alpine'])[0]!.content;
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    export async function run(p: any) {
      const { GOLDEN, NIGHT, NOON, atmosphere } = p;
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      let skyDraws = 0;
      const render = renderer.render.bind(renderer);
      renderer.render = (scene, camera) => {
        if (renderer.getRenderTarget()?.depth > 1) skyDraws++;
        render(scene, camera);
      };
      // Exercise all six faces and every PMREM texel at a small WebGL2 fixture size.
      const capture = THREE.CubeCamera.prototype.update;
      THREE.CubeCamera.prototype.update = function (drawing, scene) {
        const target = this.renderTarget;
        target.setSize(128, 128);
        for (const face of target.texture.image) face.width = face.height = target.height;
        capture.call(this, drawing, scene);
      };
      try {
        // Real GPU PMREM bake identity and invalidation.
        {
          renderer.shadowMap.enabled = false;
          const scene = new THREE.Scene();
          const root = new THREE.Group();
          root.userData.worldMeta = { size: 64, seaLevel: 12, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] }, atmosphere };
          scene.add(root);
          const cam = new THREE.PerspectiveCamera(46, 1.6, 0.25, 4000);
          const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: 'ultra' });
          const bind = renderer.setRenderTarget.bind(renderer);
          let map: THREE.WebGLRenderTarget;
          renderer.setRenderTarget = (target, face, level) => {
            if (target && target.depth > 1) map = target;
            bind(target, face, level);
          };
          atmo.attach(root, cam);
          atmo.setEnabled(true);
          const env1 = scene.environment;
          ok(env1 instanceof THREE.Texture, 'PMREM baked');
          atmo.update(cam, 0.016); atmo.update(cam, 0.016);
          eq(scene.environment, env1, 'no per-frame rebake');
          const finite = (target: THREE.WebGLRenderTarget, stage: string) => {
            const pixels = new Uint16Array(target.width * target.height * 4);
            renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, pixels);
            ok(pixels.every(v => (v & 0x7c00) !== 0x7c00), stage + ' finite ' + target.texture.name);
          };
          for (const stage of [NOON, { ...GOLDEN, sunElevationDeg: 12 }, NIGHT, NOON]) {
            atmo.setStage(stage, { bake: true });
            for (let layer = 0; layer < map.depth; layer++) {
              renderer.setRenderTarget(map, layer);
              finite(map, stage.stage + ' sky');
            }
            renderer.setRenderTarget(null);
            finite(scene.environment!.renderTarget!, stage.stage + ' environment');
          }
          renderer.setRenderTarget = bind;
          const env2 = scene.environment;
          ok(env2 instanceof THREE.Texture && env2 !== env1, 'stage change rebakes');
          atmo.setStage(NOON, { bake: true });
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
          const draws = skyDraws;
          const density = atmosphere.clouds.density;
          atmosphere.clouds.density = 0;
          atmo.setStage(NOON, { bake: true });
          eq(skyDraws, draws, 'clear sky reads the elevation table directly');
          atmosphere.clouds.density = density;
          atmo.dispose();
        }

        {
          const make = () => {
            const scene = new THREE.Scene(), root = new THREE.Group(), cam = new THREE.PerspectiveCamera();
            root.userData.worldMeta = { size: 64, worldState: { defaultStage: 'noon', timeStages: [NOON, NIGHT] }, atmosphere };
            scene.add(root);
            const atmo = createAshfoxWorldAtmosphere(scene, renderer);
            atmo.attach(root, cam); atmo.setEnabled(true);
            const state = () => JSON.stringify([atmo.getSunDirection(), atmo.getSunColor(), atmo.getWaterEnv().aerial!.uAerialHorizonBase.value]);
            return { atmo, cam, state, scene };
          };
          // A moving day takes effect whole once its sky table's row has arrived; a still takes it at once.
          const draws = skyDraws, world = make(), still = make(), before = world.state();
          eq(skyDraws - draws, 1, 'two identical views march the sky once');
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
          // Each forced probe samples the same world sky as the viewer, regardless of visit order.
          const probes = new Map<number, Uint16Array>();
          world.atmo.setStage(NOON); still.atmo.setStage(NOON); still.atmo.updateStill(still.cam);
          for (const [view, order] of [[world, [-8000, 8000]], [still, [8000, -8000]]] as const) {
            const { scene, cam, atmo } = view;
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
              ok(scene.environment !== previous, 'forced bake');
              const moved = reflection();
              ok(clean.some((v, i) => v !== moved[i]), 'cloud origin reaches reflections');
              const prior = probes.get(x);
              if (prior) ok(prior.every((v, i) => v === moved[i]), 'same origin after a cut');
              probes.set(x, moved);
            }
            atmo.setStage(NIGHT, { bake: true });
            const pmrem = THREE.PMREMGenerator.prototype, fromCube = pmrem.fromCubemap;
            const published = scene.environment!;
            let lost = false;
            published.renderTarget!.addEventListener('dispose', () => { lost = true; });
            const fault = new Error('cube failure');
            pmrem.fromCubemap = () => { throw fault; };
            try { atmo.rebake(); throw new Error('expected cube failure'); }
            catch (e) { if (e !== fault) throw e; }
            finally { pmrem.fromCubemap = fromCube; }
            ok(!lost && scene.environment === published, 'failed conversion retains lighting');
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
      GOLDEN,
      NIGHT,
      NOON,
      atmosphere: baseAtmosphere({
        alpenglow: 0.75,
        mieHalo: 0.42,
        clouds: { coverage: 0.3, altitude: 200, density: 1.15, contrast: 1.25 },
        valleyMist: { altitude: 18, density: 0.28 },
        weather: { rain: 0.6, wetness: 0.8, puddleLevel: 0.5, rippleRate: 2.4 },
      }),
    },
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmo');
};
registerTest(run());
