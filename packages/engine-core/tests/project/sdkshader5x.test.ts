import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import {
  buildChunkLodGroup,
  updateChunkLodByBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { generateRuntimeSdk } from '../../src';
import { readRecordModule } from '../../src/project/stdlib/records';
import { surfaceSampler } from '../../src/textures/surface/surfaceField';
import { emitGlslCore, gf, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { readRepo } from './harness';

// Three chunk LOD keeps sibling ground flora visible at 80m/120m and culls past 132m.
const worldRoot = new THREE.Group();
const chunk = new THREE.Group();
chunk.name = 'c_0_0';
const mk = (name: string, userData: Record<string, unknown>) =>
  Object.assign(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()), {
    name,
    userData,
  });
const lod0 = mk('c_0_0_LOD0', { ashfoxTier: 0 });
const lod1 = mk('c_0_0_LOD1', { ashfoxTier: 1 });
const flora = mk('c_0_0_LOD0_flora', { ashfoxRole: 'flora_ground', cullDistanceM: 132 });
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
for (const [z, l0, l1, fl] of [
  [-80, false, true, true],
  [-120, false, true, true],
  [-140, false, true, false],
] as const) {
  cam.position.set(32, 8, z);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.deepEqual([lod0.visible, lod1.visible, flora.visible], [l0, l1, fl]);
}

// #3023: Shared world-space hex lattice contract across Three, Godot, Unity and surface recipes.
const terrainSrc = readRepo('packages/library/std/world/surface/terrain.ashfox');
for (const id of [
  'GrassTopSurface',
  'GrassTopTropicalSurface',
  'MossSurface',
  'TundraLichenSurface',
  'DirtSurface',
  'BeachSandSurface',
  'SnowTopSurface',
  'VolcanicAshSurface',
  'TerracottaSurface',
  'AlpineRockSurface',
  'RiverbedPebbleSurface',
]) {
  const m = terrainSrc.match(new RegExp(`export design ${id}[\\s\\S]*?variation = (\\w+);`));
  assert.equal(m?.[1], 'offset', `${id} must use continuous stochastic offset variation`);
}
for (const [id, expected] of [
  ['GrassSideSurface', 'none'],
  ['BridgeTimberSurface', 'none'],
  ['AsphaltCrosswalkSurface', 'none'],
  ['AsphaltLaneDashedSurface', 'none'],
  ['CobbleRoadSurface', 'rot4'],
  ['ConcreteSlabSurface', 'rot4'],
] as const) {
  const m = terrainSrc.match(new RegExp(`export design ${id}[\\s\\S]*?variation = (\\w+);`));
  assert.equal(m?.[1], expected, `${id} variation control must stay ${expected}`);
}

const threePom = readRepo('packages/library/sdk/three/adapters/v185/shaders/worldPom.glsl');
const gdTerrain = readRepo(
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader',
);
const csTerrain = generateRuntimeSdk('unity', ['m']).find(
  (f) => f.fileName === 'AshfoxWorldTerrainArray.shader',
)!.content;
for (const [engine, src] of [
  ['three', threePom],
  ['godot', gdTerrain],
  ['unity', csTerrain],
] as const) {
  assert.ok(!src.includes('ashfoxBlockBlend'), `${engine} must delete ashfoxBlockBlend`);
  for (const sym of [
    'ashfoxHexPlaneUv',
    'ashfoxHexPlaneId',
    'ashfoxHexLattice',
    'ashfoxHexTap',
    'ashfoxLinMul',
    'ashfoxLinMulT',
  ]) {
    assert.ok(src.includes(sym), `${engine} terrain shader must use ${sym}`);
  }
}
assert.ok(gdTerrain.includes('textureGrad('), 'godot terrain uses explicit textureGrad');
assert.ok(csTerrain.includes('SampleGrad('), 'unity terrain uses explicit SampleGrad');

// Structured mineral surface replaces raw cloud fBM while preserving determinism & toroidal seams.
{
  const fbmRecipe = {
    size: 128 as const,
    seed: 7,
    ramp: ['#000000', '#ffffff'],
    contrast: 1,
    relief: 0.02,
    metallic: 0,
    roughness: { base: 0.88, from_height: 0 },
    layers: [
      {
        kernel: 'fbm' as const,
        scale: 6,
        rows: undefined,
        stagger: 0.5,
        octaves: 3,
        amount: 1,
        width: 1,
        phase: 0,
        pattern: 'vertical' as const,
        joint_depth: 0.5,
        lip: 0.22,
        amplitude: 0.08,
        under_ramp: undefined,
        under_roughness: undefined,
        under_seed: undefined,
        under_contrast: 1.35,
        border: 0.14,
        recess: 0.42,
      },
    ],
  };
  const samp = surfaceSampler(fbmRecipe);
  const sampB = surfaceSampler(fbmRecipe);
  for (const [x, y] of [
    [0, 17],
    [1, 63],
    [126, 91],
    [127, 4],
  ] as const) {
    const u = (x + 0.5) / 128;
    const v = (y + 0.5) / 128;
    assert.deepEqual(samp(u, v, 128), sampB(u, v, 128));
    assert.ok(Math.abs(samp(0, v, 128).height - samp(1, v, 128).height) < 1e-6);
    assert.ok(Math.abs(samp(u, 0, 128).height - samp(u, 1, 128).height) < 1e-6);
  }
  const texMod = readRecordModule(
    'packages/library/std/world/surface/textures.ashfox',
    fs.readFileSync('packages/library/std/world/surface/textures.ashfox', 'utf8'),
  );
  for (const id of ['grass_top_texture', 'grass_top_tropical_texture'] as const) {
    const design = texMod.typedDesigns.get(id)!;
    assert.equal(design.schema, 'surface_texture');
    const turf = surfaceSampler(design.value);
    assert.ok(Math.abs(turf(0, 0.37, 128).height - turf(1, 0.37, 128).height) < 1e-6);
    assert.ok(Math.abs(turf(0.41, 0, 128).height - turf(0.41, 1, 128).height) < 1e-6);
  }
}

// Real Chrome WebGL2 parity check on hex lattice weights, negative coords, derivatives & 6m macro signal.
registerTest(
  (async () => {
    const helper = `
vec4 probeHex(vec2 wp, vec2 dx, vec2 dy, uint mask) {
  ivec2 v1, v2, v3; vec3 w;
  ashfoxHexLattice(wp, v1, v2, v3, w);
  vec2 tx, ty; vec4 lin;
  ashfoxHexTap(wp, dx, dy, v1, 2, mask, tx, ty, lin);
  return vec4(w.x + w.y + w.z, length(tx) / length(dx), length(ty) / length(dy), dot(tx, ty) - dot(dx, dy));
}
vec4 probeMacro(float x) {
  return vec4(
    ashfoxSurfaceMacroSignal(vec3(x, 0.0, 0.0), vec2(24.0, 96.0)),
    ashfoxSurfaceMacroSignal(vec3(x + 3.0, 0.0, 0.0), vec2(24.0, 96.0)),
    ashfoxSurfaceMacroSignal(vec3(-x, 0.0, 0.0), vec2(24.0, 96.0)),
    0.0
  );
}`;
    const dx = [0.031, -0.017] as const;
    const dy = [0.013, 0.043] as const;
    const coords = [
      [-12.37, -7.81],
      [-0.01, 0.01],
      [0.0, 0.0],
      [1.0, 2.0],
      [63.99, -64.01],
    ] as const;
    const probes = [
      ...coords.map(
        ([x, z]) =>
          `probeHex(vec2(${gf(x)}, ${gf(z)}), vec2(${gf(dx[0])}, ${gf(dx[1])}), vec2(${gf(dy[0])}, ${gf(dy[1])}), 4u)`,
      ),
      `probeHex(vec2(-3.2, 5.7), vec2(${gf(dx[0])}, ${gf(dx[1])}), vec2(${gf(dy[0])}, ${gf(dy[1])}), 3u)`,
      `probeMacro(2.0)`,
    ];
    const [rows] = await runWebgl2Probes([
      {
        label: 'sdkshader5x-hex-parity',
        glsl: `${emitGlslCore('noise', 'surface')}\n${helper}`,
        main: probeSwitch(probes),
        count: probes.length,
      },
    ]);
    for (let i = 0; i < coords.length + 1; i += 1) {
      const [wSum, rx, ry, dotErr] = rows![i]!;
      assert.ok(Math.abs(wSum! - 1.0) < 1e-5, `hex weight sum=${wSum}`);
      assert.ok(Math.abs(rx! - 1.0) < 5e-4 && Math.abs(ry! - 1.0) < 5e-4, `grad scale ${rx},${ry}`);
      assert.ok(Math.abs(dotErr!) < 1e-5, `grad dot drift=${dotErr}`);
    }
    const [m0, m3, mNeg] = rows![rows!.length - 1]!;
    assert.ok(
      Math.abs(m0! - m3!) > 0.02,
      `expected 4-8m macro variation between 2m and 5m: ${m0} vs ${m3}`,
    );
    assert.ok(mNeg! >= -1.0 && mNeg! <= 1.0);
    console.log('sdkshader5x: chunk LOD, ground flora cull & hex terrain parity verified');
  })(),
);
