import { cell } from '../support/blocks';
import { testBridgeProfiles, testSurfaceCatalog, testStructureCatalog } from '../support/look';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, rasterizeCanonicalTexture } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import type { StructureBakedBatch, StructureGrid } from '../../src/compiler/structure/contract';
import { DIRS6 } from '../../src/compiler/structure/gridQuery';
import {
  computeFaceShade,
  computeStructureLighting,
} from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildModelLod2Mesh } from '../../src/export/targets/gltf/lod/modelLod';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { createSceneProject } from '../helpers';

// Gate: a lit material's COLOR_0 (and lit base colour) carries no direction-dependent or
// coloured light. Every producer is checked: structure faces (with an eave overhang),
// structure LOD1, model LOD2, world terrain, and lit texture tone / AO channels.

const close = (a: number, b: number, eps: number, label: string) =>
  assert.ok(Math.abs(a - b) <= eps, `${label}: expected ${b}, got ${a}`);

const assertGrey = (colors: ArrayLike<number>, stride: number, label: string): void => {
  for (let i = 0; i + 2 < colors.length; i += stride) {
    close(colors[i + 1]!, colors[i]!, 1e-9, `${label} g==r at ${i}`);
    close(colors[i + 2]!, colors[i]!, 1e-9, `${label} b==r at ${i}`);
    assert.ok(colors[i]! >= 0 && colors[i]! <= 1, `${label} in [0,1] at ${i}`);
  }
};

// 1. Structure eave overhang: slabs and stairs above every side face of a block at y=3.
const [gw, gh, gd] = [5, 7, 5];
const cells = gw * gh * gd;
const at = (x: number, y: number, z: number) => (y * gd + z) * gw + x;
const voxels = new Int32Array(cells);
voxels[at(2, 3, 2)] = 1;
voxels[at(2, 4, 2)] = 1;
voxels[at(2, 4, 1)] = 2;
voxels[at(2, 4, 3)] = 2;
voxels[at(1, 4, 2)] = 3;
voxels[at(3, 4, 2)] = 3;
const eaveGrid: StructureGrid = {
  id: 'eave',
  trim: testStructureCatalog.trim,
  dataVersion: 3955,
  density: 1,
  seed: 1,
  size: [gw, gh, gd],
  states: [
    'minecraft:air',
    'minecraft:oak_planks',
    'minecraft:smooth_stone_slab[type=bottom]',
    'minecraft:oak_stairs[facing=north,half=bottom]',
  ].map(cell),
  voxels: publishReadonly(voxels),
  customTags: new Array(cells).fill(null),
  customPlacements: [],
  floors: [],
  rooms: [],
  openings: [],
  sockets: [],
  hasRoofTrim: false,
  roofCount: 1,
  dormerCount: 0,
  chimneyCount: 0,
  semanticStats: {
    roomCount: 0,
    facadeCount: 0,
    stairCount: 0,
    weatheringCount: 0,
    rawSetCount: 6,
  },
};
const eaveDescs = eaveGrid.states.map(describeBlockState);
assert.equal(eaveDescs[2]!.shape, 'slab');
assert.equal(eaveDescs[3]!.shape, 'stair');
const eaveLight = computeStructureLighting(eaveGrid, eaveDescs, {}).lighting;
const openSky = { size: eaveGrid.size, sky: new Uint8Array(cells).fill(255) };
for (const lighting of [openSky, eaveLight]) {
  const faces = DIRS6.map((dir) => [
    ...computeFaceShade(eaveGrid, eaveDescs, lighting, 2, 3, 2, dir, false, gh).colors,
  ]);
  for (const [i, face] of faces.entries()) assertGrey(face, 3, `eave ${DIRS6[i]}`);
  if (lighting === openSky) {
    for (const [i, face] of faces.entries()) {
      assert.deepEqual(face, faces[0], `${DIRS6[i]} face must match under an open sky`);
    }
  }
  const sides = (['north', 'south', 'east', 'west'] as const).map(
    (dir) => computeFaceShade(eaveGrid, eaveDescs, lighting, 2, 3, 2, dir, false, gh).colors[0]!,
  );
  for (const side of sides) close(side, sides[0]!, 1e-9, 'eave side faces share one factor');
}

// 2. Structure full mesh and LOD1: a floating overhung block (above the moss band) is grey.
const structSrc = `ashfox 1
structure eave_post {
  size = (5b, 7b, 5b);
  palette {
    stone = oak_planks;
    slab = smooth_stone_slab(type = bottom);
    stair = oak_stairs(facing = north, half = bottom);
  }
  set { at = (2b, 3b, 2b); block = stone; }
  set { at = (2b, 4b, 2b); block = stone; }
  set { at = (2b, 4b, 1b); block = slab; }
  set { at = (2b, 4b, 3b); block = slab; }
  set { at = (1b, 4b, 2b); block = stair; }
  set { at = (3b, 4b, 2b); block = stair; }
}`;
const product = compileStructureUnits(
  testStructureCatalog,
  'eave_post.ashfox',
  new Map([['eave_post.ashfox', parseStructureSource(structSrc, 'eave_post.ashfox')]]),
  {},
  (_o, spec) => spec,
);
const greyBatches = (batches: readonly StructureBakedBatch[], label: string) => {
  assert.ok(
    batches.some((b) => b.colors.length > 0),
    `${label} has colours`,
  );
  for (const b of batches) assertGrey(b.colors, 3, `${label} ${b.textureId}`);
};
greyBatches(product.bakedMesh.batches, 'structure LOD0');
greyBatches(product.lodLevels!.lod1.batches, 'structure LOD1');

// 3. Model LOD2: one cube, one texture on all six faces -> six identical face colours.
const lod2 = buildModelLod2Mesh(createSceneProject());
assert.ok(lod2.colors.length >= 6 * 4 * 3, 'LOD2 emits the cube faces');
for (let i = 0; i < lod2.colors.length; i += 3) {
  assert.deepEqual(
    [lod2.colors[i], lod2.colors[i + 1], lod2.colors[i + 2]],
    [lod2.colors[0], lod2.colors[1], lod2.colors[2]],
    `LOD2 vertex ${i / 3} colour must not depend on face direction`,
  );
}

// 4. World terrain: skylight and moisture never bake shade or colour into terrain columns.
const n = 4;
const field = (v: number) => new Float32Array(n * n).fill(v);
const skylight = new Float32Array(n * n);
for (let gz = 0; gz < n; gz += 1) for (let gx = 0; gx < n; gx += 1) skylight[gz * n + gx] = gx / 3;
const mkWorld = (sky: Float32Array) =>
  ({
    ...testSurfaceCatalog,
    heightfield: {
      size: n,
      gridSize: n,
      cellSize: 1,
      heights: field(0),
      waterLevel: field(-10),
      riverMask: field(0),
      roadMask: field(0),
      roadSurface: new Uint8Array(n * n),
      biomes: new Uint8Array(n * n),
      biomeProfiles: testBridgeProfiles.biomes,
      roadBindings: testBridgeProfiles.roadBindings,
      moisture: field(0.5),
      cavePortalMask: new Uint8Array(n * n),
      skylight: sky,
    },
  }) as unknown as WorldProduct;
const scratchA = ensureChunkColumnScratch(null, n * n);
const scratchB = ensureChunkColumnScratch(null, n * n);
fillChunkColumnScratch(mkWorld(skylight), -n / 2, -n / 2, 1, n, scratchA);
fillChunkColumnScratch(mkWorld(field(1)), -n / 2, -n / 2, 1, n, scratchB);
assert.deepEqual(scratchA.slots, scratchB.slots, 'terrain column slots ignore skylight');
assert.deepEqual(scratchA.keys, scratchB.keys, 'terrain column merge keys ignore skylight');

// 5. Lit textures: no directional tone in base colour, and contact AO never tilts normals.
const workspace = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'gate',
  packages: [
    {
      name: 'gate',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const texSource = (mode: 'default' | 'emissive', ao: boolean, grain: boolean) => `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } } }
  resource Skin : surface_contract { chart blk { layout = box; coverage = opaque; } chart nb { layout = box; coverage = opaque; } material = opaque; }
  surface skin: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      render_mode = ${mode};
      palette { bg = #101010; coat = (#402010, #804020, #c06030); }
      chart blk { layout = box; fill = coat; ${grain ? '' : 'grain = none;'} ${ao ? 'pattern ao { strength = 0.9; radius = 2u; }' : ''} }
      chart nb { layout = box; fill = coat; }
      grain clustered { seed = 7; }
      tone voxel;
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube block { at = (-3u, 0u, -3u); size = (6u, 6u, 6u); surface = skin.blk; }
        cube nb { at = (3u, 0u, -3u); size = (4u, 6u, 6u); surface = skin.nb; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body { skeleton = R; skin = skin; }
}`;
const compileTex = (mode: 'default' | 'emissive', ao: boolean, grain = false) => {
  const out = compileDirectoryWorkspace(workspace, [
    { path: 'assets/models/main.ashfox', source: texSource(mode, ao, grain) },
  ]);
  assert.equal(out.ok, true, out.ok ? '' : JSON.stringify(out.diagnostics));
  const prod = out.ok ? out.products[0] : undefined;
  assert.ok(prod && prod.kind === 'model');
  if (!prod || prod.kind !== 'model') throw new Error('model product expected');
  const tex = Object.values(prod.model.textures)[0]!;
  const node = prod.model.scene.nodes['body/root/block']!;
  if (node.kind !== 'cube') throw new Error('cube expected');
  const rgba = rasterizeCanonicalTexture(tex.width, tex.height, {
    ...tex.raster!,
    alphaMasks: tex.raster!.alphaMasks ?? [],
  }).rgba.copy();
  const region = (dir: 'up' | 'down') => {
    const uv = node.faces[dir].uv!;
    const out: number[] = [];
    for (let y = Math.min(uv[1], uv[3]); y < Math.max(uv[1], uv[3]); y += 1) {
      for (let x = Math.min(uv[0], uv[2]); x < Math.max(uv[0], uv[2]); x += 1) {
        const o = (y * tex.width + x) * 4;
        out.push(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!);
      }
    }
    return out;
  };
  return { tex, up: region('up'), down: region('down') };
};
const lit = compileTex('default', false);
assert.deepEqual(lit.up, lit.down, 'lit up/down faces must share base colour');
const unlit = compileTex('emissive', false);
assert.notDeepEqual(unlit.up, unlit.down, 'unlit (emissive) targets keep authored voxel tone');
const litGrain = compileTex('default', false, true);
const litAo = compileTex('default', true, true);
assert.ok(litAo.tex.pbr?.metallicRoughness, 'contact AO is carried by ORM.R');
assert.ok(litAo.tex.pbr?.normal, 'grain relief emits a normal map');
assert.deepEqual(
  litAo.tex.pbr?.normal,
  litGrain.tex.pbr?.normal,
  'contact AO must not change the normal map',
);
