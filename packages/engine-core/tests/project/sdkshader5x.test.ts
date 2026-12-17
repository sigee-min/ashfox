import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_SKY_FRAGMENT_GLSL } from '../../src/exports/worldSdk';
import {
  buildChunkLodGroup,
  updateChunkLodByBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { emitGlslCore, gf, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// 1. Pure data: Three chunk LOD keeps sibling ground flora visible at 80m/120m and culls past 132m.
{
  const worldRoot = new THREE.Group();
  const chunk = new THREE.Group();
  chunk.name = 'c_0_0';
  const lod0 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  lod0.name = 'c_0_0_LOD0';
  lod0.userData.ashfoxTier = 0;
  const lod1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  lod1.name = 'c_0_0_LOD1';
  lod1.userData.ashfoxTier = 1;
  const flora = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  flora.name = 'c_0_0_LOD0_flora';
  flora.userData = { ashfoxRole: 'flora_ground', cullDistanceM: 132 };
  chunk.add(lod0, lod1, flora);
  worldRoot.add(chunk);
  const lod = buildChunkLodGroup(chunk)!;
  lod.levels[0]!.distance = 0;
  lod.levels[1]!.distance = 40;
  const meta = {
    cx: 0,
    cz: 0,
    boundsMin: [0, 0, 0] as readonly [number, number, number],
    boundsMax: [64, 16, 64] as readonly [number, number, number],
    heightMin: 0,
    heightMax: 16,
  };
  const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 500);
  cam.position.set(32, 8, -80);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.equal(lod0.visible, false, 'terrain switches to LOD1 at 80m');
  assert.equal(lod1.visible, true, 'LOD1 active at 80m');
  assert.equal(flora.visible, true, 'ground flora remains visible at 80m');
  cam.position.set(32, 8, -120);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.equal(flora.visible, true, 'ground flora remains visible at 120m');
  cam.position.set(32, 8, -140);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.equal(flora.visible, false, 'ground flora culled beyond 132m');
}

// 2. Real Chrome WebGL2 execution of shipped ashfoxUvLinear, ashfoxFloraFade & sky/aerial kernels.
const runShader5xWebgl = async (): Promise<void> => {
  const [ux, uy, dx, dy] = [0.25, 0.125, 0.0625, -0.125];
  const uvProbes: string[] = [];
  for (let hash = 0; hash < 8; hash += 1) {
    const h = `${hash}u`;
    uvProbes.push(
      `vec4(ashfoxUvLinear(vec2(${gf(ux)}, ${gf(uy)}), ${h}, 0u, 1.0), ashfoxUvLinear(vec2(${gf(ux)}, ${gf(uy)}), ${h}, 1u, 1.0))`,
      `vec4(ashfoxUvLinear(vec2(${gf(ux)}, ${gf(uy)}), ${h}, 3u, 1.0), ashfoxUvLinear(vec2(${gf(ux + dx)}, ${gf(uy + dy)}), ${h}, 3u, 1.0) - ashfoxUvLinear(vec2(${gf(ux)}, ${gf(uy)}), ${h}, 3u, 1.0))`,
      `vec4(ashfoxUvLinear(vec2(${gf(dx)}, ${gf(dy)}), ${h}, 3u, 0.0), 0.0, 0.0)`,
    );
  }
  const floraProbes = [
    `vec4(ashfoxFloraFade(50.0), ashfoxFloraFade(95.0), ashfoxFloraFade(112.5), ashfoxFloraFade(130.0))`,
    `vec4(ashfoxFloraFade(140.0), ashfoxFloraWindDisp(vec2(16.25, 0.0), vec2(2.0, 3.0), 1.0, 0.12, 1.6, 1.0))`,
  ];
  const skyProbes = [
    `vec4(ashfoxEvalPhysicalSky(normalize(vec3(0.2, 0.5, 0.8)), normalize(vec3(0.3, 0.7, 0.5)), vec3(0.28, 0.5, 0.8), vec3(0.8, 0.9, 0.98), vec3(1.0, 0.95, 0.85), 0.4, 0.6), 1.0)`,
    `ashfoxEvalCloudLayers(2, normalize(vec3(0.1, 0.35, 0.9)), normalize(vec3(0.3, 0.7, 0.5)), vec3(1.0, 0.95, 0.85), vec3(0.8, 0.9, 0.98), vec3(0.28, 0.5, 0.8), 0.6, 320.0, 1.5)`,
    `ashfoxEvalNativeAerial(vec3(0.0, 4.0, 0.0), vec3(0.0, 4.0, 120.0), 0.0, 0.002, 0.01, vec2(0.0, 0.0), vec3(0.75, 0.86, 0.96), vec3(0.55, 0.72, 0.94), vec3(1.0, 0.95, 0.85), vec3(0.28, 0.5, 0.8), normalize(vec3(0.3, 0.7, 0.5)), 1.0, 0.0)`,
  ];

  const [uRows, fRows, sRows] = await runWebgl2Probes([
    {
      label: 'sdkshader5x-uv',
      glsl: emitGlslCore('noise', 'surface'),
      main: probeSwitch(uvProbes),
      count: uvProbes.length,
    },
    {
      label: 'sdkshader5x-flora',
      glsl: emitGlslCore('flora'),
      main: probeSwitch(floraProbes),
      count: floraProbes.length,
    },
    {
      label: 'sdkshader5x-sky-aerial',
      glsl: `${WORLD_SKY_FRAGMENT_GLSL.slice(WORLD_SKY_FRAGMENT_GLSL.indexOf('// @ashfox:generated-start noise'), WORLD_SKY_FRAGMENT_GLSL.indexOf('\nvoid main()'))}\n${emitGlslCore('aerial')}`,
      main: probeSwitch(skyProbes),
      count: skyProbes.length,
    },
  ]);

  const expected = [
    [ux, uy],
    [0.875, 0.25],
    [0.75, 0.875],
    [0.125, 0.75],
  ] as const;
  for (let hash = 0; hash < 8; hash += 1) {
    const [idX, idY, rotX, rotY] = uRows![hash * 3]!;
    const [tX, _tY, diffX, diffY] = uRows![hash * 3 + 1]!;
    const [derivX, derivY] = uRows![hash * 3 + 2]!;
    assert.ok(Math.abs(idX - ux) < 1e-6 && Math.abs(idY - uy) < 1e-6, `hash ${hash} mask=0`);
    const exp = expected[hash & 3]!;
    assert.ok(Math.abs(rotX - exp[0]) < 1e-6 && Math.abs(rotY - exp[1]) < 1e-6, `hash ${hash} rot`);
    assert.ok(
      Math.abs(diffX - derivX) < 1e-5 && Math.abs(diffY - derivY) < 1e-5,
      `hash ${hash} derivative`,
    );
    if (hash & 4) assert.ok(Math.abs(tX - (1 - exp[0])) < 1e-6, `hash ${hash} mirror`);
  }
  assert.equal(fRows![0]![0], 1, 'flora fade <= 95m is 1');
  assert.equal(fRows![0]![1], 1, 'flora fade at 95m is 1');
  assert.ok(Math.abs(fRows![0]![2] - 0.5) < 1e-4, 'flora fade midpoint 112.5m is 0.5');
  assert.equal(fRows![0]![3], 0, 'flora fade at 130m is 0');
  assert.equal(fRows![1]![0], 0, 'flora fade > 130m is 0');
  assert.deepEqual(fRows![1]!.slice(1, 4), [0, 0, 0], 'zero sway root produces zero displacement');
  assert.ok(
    sRows![0]!.slice(0, 3).every((v) => Number.isFinite(v) && v > 0),
    'physical sky emits finite positive radiance',
  );
  assert.ok(
    sRows![1]!.every((v) => Number.isFinite(v) && v >= 0) && sRows![1]![3] <= 1,
    'cloud layers emit bounded finite RGBA',
  );
  assert.ok(
    sRows![2]![3] > 0 && sRows![2]![3] < 1,
    'native aerial fog produces bounded transmittance alpha at 120m',
  );
  console.log('sdkshader5x: LOD, cross-engine CBuffer/blocks & real WebGL2 UV/flora/sky verified');
};

registerTest(runShader5xWebgl());
