import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { NIGHT, NOON } from '../support/worldatmo';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

/** The one-pass fog and horizon mix of the atmosphere, in real Chrome WebGL2 without a world. */
const run = async (): Promise<void> => {
  const threeTs = generateAllRuntimeSdks(['world.alpine']).three[0]!.content;
  const gpu = await runBrowserModule<{ readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    export async function run(p: any) {
      const { NIGHT, NOON } = p;
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      try {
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
        return { glErr: gl.getError() };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    { NIGHT, NOON },
  );
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmofog');
  console.log('sdkatmofog: single-pass fog horizon mix verified');
};

registerTest(run());
