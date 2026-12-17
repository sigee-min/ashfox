import { testBridgeProfiles, testStructureCatalog, testSurfaceCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, rasterizeCanonicalTexture } from '../../src';
import type { StructureBakedBatch, StructureGrid } from '../../src/compiler/structure/contract';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildModelLod2Mesh } from '../../src/export/targets/gltf/lod/modelLod';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { createSceneProject } from '../helpers';
import { compileDirModel, makeStructureGrid, simpleModelSource } from '../audit/harness';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { compileGltfPrimitive } from '../../src/export/targets/gltf/mesh/primitive';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import type { PropGeometry } from '../../src/export/targets/gltf/world/worldModelProp';

import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { testPropModels } from '../support/propbundle';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { VOXEL_AO_CURVE, aoQuadFlip, voxelAoLevel } from '../../src/math/voxelAo';
import { DIRS6 } from '../../src/compiler/structure/gridQuery';
import { bakeSubVoxelContactAo } from '../../src/compiler/structure/interior/contactAo';
import {
  FACE_BASIS,
  computeFaceShade,
  computeStructureLighting,
} from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { writeVertexShade } from '../../src/compiler/structure/weather/vertexWeather';
import {
  linearChannelToSrgb,
  srgb,
  srgbChannelToLinear,
  srgbFromHex,
  toLinear,
} from '../../src/textures/colorSpace';
import { linearVertexColors } from '../../src/textures/vertexColor';

const close = (actual: number, expected: number, eps = 1e-4, label = '') =>
  assert.ok(Math.abs(actual - expected) <= eps, `${label} expected ${expected}, got ${actual}`);

// 1. sRGB transfer functions (IEC 61966-2-1) and their round trip.
close(srgbChannelToLinear(0.5), 0.214, 1e-3, 'sRGB 0.5');
close(srgbChannelToLinear(0), 0);
close(srgbChannelToLinear(1), 1);
close(srgbChannelToLinear(0.02), 0.02 / 12.92, 1e-9, 'linear toe');
for (let i = 0; i <= 255; i += 15) {
  close(linearChannelToSrgb(srgbChannelToLinear(i / 255)), i / 255, 1e-9, `round trip ${i}`);
}
assert.equal(linearChannelToSrgb(-1), 0);
close(linearChannelToSrgb(2), 1, 1e-12, 'clamped high');
assert.deepEqual([...toLinear(srgbFromHex('#ffffff'))], [1, 1, 1]);

// 2. Shared voxel AO kernel.
assert.equal(voxelAoLevel(0, 0, 0), 0);
assert.equal(voxelAoLevel(0, 0, 1), 1);
assert.equal(voxelAoLevel(1, 0, 1), 2);
assert.equal(voxelAoLevel(1, 1, 0), 3);
assert.deepEqual(VOXEL_AO_CURVE, [1.0, 0.78, 0.58, 0.4]);
assert.equal(aoQuadFlip(2, 0, 1, 0), true);
assert.equal(aoQuadFlip(0, 1, 0, 1), false);

const vertexRgb = (geom: PropGeometry, v: number) => {
  const { stride, values } = geom.colors;
  return [values[v * stride]!, values[v * stride + 1]!, values[v * stride + 2]!];
};

// 3. Compiled .ashfox prop models emit valid in-range linear vertex colors (stride 4, alpha = 1).
const propModels = testPropModels();
const benchSolid = resolvePropBundle('village_bench', propModels).solid;
assert.ok(benchSolid.positions.length > 0, 'compiled prop emits geometry');
assert.equal(benchSolid.colors.stride, 4);
for (let v = 0; v < benchSolid.positions.length / 3; v += 1) {
  for (const c of vertexRgb(benchSolid, v)) {
    assert.ok(c >= 0 && c <= 1, `vertex ${v} linear channel in [0, 1]`);
  }
  assert.equal(benchSolid.colors.values[v * 4 + 3], 1);
}

// 4. Synthetic lone-quad linear color geometry for COLOR_0 quantization check below.
const greyLinear = srgbChannelToLinear(0.5);
const lone: PropGeometry = {
  roles: ['prop_metal', 'prop_metal', 'prop_metal', 'prop_metal'],
  positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  indices: [0, 1, 2, 0, 2, 3],
  colors: linearVertexColors(
    [
      greyLinear,
      greyLinear,
      greyLinear,
      1,
      greyLinear,
      greyLinear,
      greyLinear,
      1,
      greyLinear,
      greyLinear,
      greyLinear,
      1,
      greyLinear,
      greyLinear,
      greyLinear,
      1,
    ],
    4,
  ),
};

// 4b. Foliage albedo carries no sky-from-above height tone (6-face identical block invariant).
const treeProbe = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world leaf_color_probe {
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter pines { asset = scots_pine; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
  scatter oaks { asset = english_oak; biome = any; density = 0.25; min_spacing = 8; avoid = [settlements]; }
}`,
    'leaf_color_probe.ashfox',
  ),
);
const probeLeaves = buildVoxelRegionMesh(treeProbe, -32, -32, 64, 1).leaves!;
assert.ok(probeLeaves && probeLeaves.positions.length > 0, 'leaf blocks emitted');
const leafCount = probeLeaves.positions.length / 3;
const leafYs = Array.from({ length: leafCount }, (_, v) => probeLeaves.positions[v * 3 + 1]!);
const [lMinY, lMaxY] = [Math.min(...leafYs), Math.max(...leafYs)];
const leafBands: [number[], number[]] = [[], []];
for (let v = 0; v < leafCount; v += 1) {
  const gVal = probeLeaves.colors.values[v * 4 + 1]!;
  leafBands[(leafYs[v]! - lMinY) / Math.max(1e-4, lMaxY - lMinY) < 0.6 ? 0 : 1].push(gVal);
}
const bandMean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
assert.ok(leafBands[0].length > 0 && leafBands[1].length > 0, 'leaves present in both bands');
const leafRatio = bandMean(leafBands[1]) / bandMean(leafBands[0]);
assert.ok(leafRatio < 1.25, `canopy top/bottom albedo ratio ${leafRatio} is a height tone`);

// 5. COLOR_0 bytes are linear: sRGB 0.5 grey quantizes to 55, not 128.
const writer = new GltfBinaryWriter();
const prim = compileGltfPrimitive(
  writer,
  lone.positions,
  lone.normals,
  undefined,
  undefined,
  0,
  lone.indices,
  lone.colors,
);
const colorAccessor = writer.state.accessors[prim.attributes.COLOR_0!]!;
assert.equal(colorAccessor.componentType, 5121);
assert.equal(colorAccessor.normalized, true);
const view = writer.state.bufferViews[colorAccessor.bufferView!]!;
const bin = writer.toUint8Array();
const stride = view.byteStride ?? 4;
for (let v = 0; v < colorAccessor.count; v += 1) {
  const at = (view.byteOffset ?? 0) + (colorAccessor.byteOffset ?? 0) + v * stride;
  assert.deepEqual([bin[at], bin[at + 1], bin[at + 2], bin[at + 3]], [55, 55, 55, 255]);
}

// 6. Voxel leaf blocks emit one in-range linear color per vertex.
assert.equal(
  probeLeaves.colors.values.length / probeLeaves.colors.stride,
  probeLeaves.positions.length / 3,
);
for (let i = 0; i < probeLeaves.colors.values.length; i += 1) {
  const value = probeLeaves.colors.values[i]!;
  assert.ok(value >= 0 && value <= 1, `channel ${i} in range`);
}

// 7. Structure vertex shade stays linear: no transfer function on the way out.
const shadeOut = new Array<number>(3);
writeVertexShade(shadeOut, 0, 1, 1, 1, 3);
assert.deepEqual(shadeOut, [0.4, 0.4, 0.4]);
writeVertexShade(shadeOut, 0, 0.5, 0.25, 0.125, 0);
assert.deepEqual(shadeOut, [0.5, 0.25, 0.125]);

// 8. Gate: lit structure COLOR_0 carries no direction-dependent factor. A lone block under an
// open sky has the same occlusion on all six faces, so every face must carry the same color;
// a per-direction shade, sun term or block/torch light would split them. Overhangs, LODs,
// world terrain and lit textures are gated in colorgate.test.ts.
assert.ok(
  DIRS6.every((dir) => !('shade' in FACE_BASIS[dir])),
  'FACE_BASIS must not carry a shade',
);
const [gw, gh, gd] = [5, 7, 5];
const cells = gw * gh * gd;
const voxels = new Int32Array(cells);
const stoneIdx = (3 * gd + 2) * gw + 2;
voxels[stoneIdx] = 1;
voxels[(5 * gd + 0) * gw + 0] = 2;
const loneGrid: StructureGrid = {
  id: 'lone',
  trim: testStructureCatalog.trim,
  dataVersion: 3955,
  density: 1,
  seed: 1,
  size: [gw, gh, gd],
  states: ['minecraft:air', 'minecraft:stone', 'minecraft:lantern'].map(cell),
  voxels: publishReadonly(voxels),
  customTags: new Array(cells).fill(null),
  customPlacements: [],
  floors: [],
  rooms: [],
  openings: [],
  sockets: [],
  hasRoofTrim: false,
  roofCount: 0,
  dormerCount: 0,
  chimneyCount: 0,
  semanticStats: {
    roomCount: 0,
    facadeCount: 0,
    stairCount: 0,
    weatheringCount: 0,
    rawSetCount: 2,
  },
};
const descs = loneGrid.states.map(describeBlockState);
const built = computeStructureLighting(loneGrid, descs, {});
assert.deepEqual(Object.keys(built.lighting).sort(), ['size', 'sky']);
assert.equal(built.lights.length, 1, 'the lantern compiles to one runtime light descriptor');
const openSky = { size: loneGrid.size, sky: new Uint8Array(cells).fill(255) };
for (const lighting of [openSky, built.lighting]) {
  const faces = DIRS6.map((dir) => [
    ...computeFaceShade(loneGrid, descs, lighting, 2, 3, 2, dir, false, gh).colors,
  ]);
  for (const face of faces) {
    for (const c of face) assert.ok(c >= 0 && c <= 1, 'COLOR_0 stays in linear range');
  }
  for (const [i, face] of faces.entries()) {
    for (let c = 0; c < face.length; c += 3) {
      assert.ok(face[c] === face[c + 1] && face[c] === face[c + 2], `${DIRS6[i]} is grey`);
    }
    // The computed sky field occludes the cell under the block (view-independent sky
    // visibility), so only the down face may be darker; every other face must match.
    if (lighting === openSky || DIRS6[i] !== 'down') {
      assert.deepEqual(face, faces[0], `${DIRS6[i]} face must match: no directional shade`);
    } else {
      assert.ok(face[0]! <= faces[0]![0]!, 'down face is occluded, never brightened');
    }
  }
}

// 9. Interior sub-voxel COLOR_0 is contact AO only: an unoccluded box is 1 on every corner.
const contactAo = bakeSubVoxelContactAo(
  {
    room_id: 'r',
    units_per_block: 16,
    boxes: [
      {
        id: 'crate',
        from_16: [0, 0, 0],
        to_16: [16, 16, 16],
        collides: true,
        contactShade: false,
        lightSource: false,
        tile_id: 'oak',
        layer: 'opaque',
      },
    ],
    clear_path_cells: [],
    corbel_blocked_cells: [],
  },
  0.45,
);
assert.deepEqual([...contactAo.get('crate')!], new Array(24).fill(1));

// 10. Color gate: no directional/coloured light in COLOR_0 across structure eave/LOD1, model LOD2, terrain, and lit textures.
const testLitColorGate = (): void => {
  const close = (a: number, b: number, eps: number, label: string) =>
    assert.ok(Math.abs(a - b) <= eps, `${label}: expected ${b}, got ${a}`);
  const assertGrey = (colors: ArrayLike<number>, stride: number, label: string): void => {
    for (let i = 0; i + 2 < colors.length; i += stride) {
      close(colors[i + 1]!, colors[i]!, 1e-9, `${label} g==r at ${i}`);
      close(colors[i + 2]!, colors[i]!, 1e-9, `${label} b==r at ${i}`);
      assert.ok(colors[i]! >= 0 && colors[i]! <= 1, `${label} in [0,1] at ${i}`);
    }
  };
  const g = makeStructureGrid([5, 7, 5], { id: 'eave', density: 1, roofCount: 1 });
  g.set(2, 3, 2, 'minecraft:oak_planks');
  g.set(2, 4, 2, 'minecraft:oak_planks');
  g.set(2, 4, 1, 'minecraft:smooth_stone_slab[type=bottom]');
  g.set(2, 4, 3, 'minecraft:smooth_stone_slab[type=bottom]');
  g.set(1, 4, 2, 'minecraft:oak_stairs[facing=north,half=bottom]');
  g.set(3, 4, 2, 'minecraft:oak_stairs[facing=north,half=bottom]');
  const eaveDescs = g.grid.states.map(describeBlockState);
  assert.equal(eaveDescs[2]!.shape, 'slab');
  assert.equal(eaveDescs[3]!.shape, 'stair');
  const eaveLight = computeStructureLighting(g.grid, eaveDescs, {}).lighting;
  const openSkyEave = { size: g.grid.size, sky: new Uint8Array(5 * 7 * 5).fill(255) };
  for (const lighting of [openSkyEave, eaveLight]) {
    const faces = DIRS6.map((dir) => [
      ...computeFaceShade(g.grid, eaveDescs, lighting, 2, 3, 2, dir, false, 7).colors,
    ]);
    for (const [i, face] of faces.entries()) assertGrey(face, 3, `eave ${DIRS6[i]}`);
    if (lighting === openSkyEave) {
      for (const [i, face] of faces.entries())
        assert.deepEqual(face, faces[0], `${DIRS6[i]} open sky`);
    }
    const sides = (['north', 'south', 'east', 'west'] as const).map(
      (dir) => computeFaceShade(g.grid, eaveDescs, lighting, 2, 3, 2, dir, false, 7).colors[0]!,
    );
    for (const side of sides) close(side, sides[0]!, 1e-9, 'eave side faces share one factor');
  }

  const structSrc = `ashfox 1\nstructure eave_post {\n  size = (5b, 7b, 5b);\n  palette { stone = oak_planks; slab = smooth_stone_slab(type = bottom); stair = oak_stairs(facing = north, half = bottom); }\n  set { at = (2b, 3b, 2b); block = stone; } set { at = (2b, 4b, 2b); block = stone; }\n  set { at = (2b, 4b, 1b); block = slab; } set { at = (2b, 4b, 3b); block = slab; }\n  set { at = (1b, 4b, 2b); block = stair; } set { at = (3b, 4b, 2b); block = stair; }\n}`;
  const product = compileStructureUnits(
    testStructureCatalog,
    'eave_post.ashfox',
    new Map([['eave_post.ashfox', parseStructureSource(structSrc, 'eave_post.ashfox')]]),
    {},
    (_o, s) => s,
  );
  const greyBatches = (batches: readonly StructureBakedBatch[], label: string) => {
    assert.ok(
      batches.some((b) => b.colors.length > 0),
      label,
    );
    for (const b of batches) assertGrey(b.colors, 3, `${label} ${b.textureId}`);
  };
  greyBatches(product.bakedMesh.batches, 'structure LOD0');
  greyBatches(product.lodLevels!.lod1.batches, 'structure LOD1');

  const lod2 = buildModelLod2Mesh(createSceneProject());
  assert.ok(lod2.colors.length >= 6 * 4 * 3);
  for (let i = 0; i < lod2.colors.length; i += 3) {
    assert.deepEqual(
      [lod2.colors[i], lod2.colors[i + 1], lod2.colors[i + 2]],
      [lod2.colors[0], lod2.colors[1], lod2.colors[2]],
    );
  }

  const n = 4;
  const field = (v: number) => new Float32Array(n * n).fill(v);
  const skylight = new Float32Array(n * n);
  for (let gz = 0; gz < n; gz += 1)
    for (let gx = 0; gx < n; gx += 1) skylight[gz * n + gx] = gx / 3;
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
  assert.deepEqual(scratchA.slots, scratchB.slots);
  assert.deepEqual(scratchA.keys, scratchB.keys);

  const compileTex = (mode: 'default' | 'emissive', ao: boolean, grain = false) => {
    const prod = compileDirModel(
      simpleModelSource({
        charts: ['blk', 'nb'],
        textureHead: `render_mode = ${mode};`,
        palette: 'bg = #101010; coat = (#402010, #804020, #c06030);',
        chartRules: `chart blk { layout = box; fill = coat; ${grain ? '' : 'grain = none;'} ${ao ? 'pattern ao { strength = 0.9; radius = 2u; }' : ''} } chart nb { layout = box; fill = coat; }`,
        textureTail: 'grain clustered { seed = 7; } tone voxel;',
        geometry: `bone root { cube block { at = (-3u, 0u, -3u); size = (6u, 6u, 6u); surface = skin.blk; } cube nb { at = (3u, 0u, -3u); size = (4u, 6u, 6u); surface = skin.nb; } }`,
        profile: '',
      }),
      { name: 'gate' },
    );
    const tex = Object.values(prod.model.textures)[0]!;
    const node = prod.model.scene.nodes['b/root/block']!;
    assert.equal(node.kind, 'cube');
    const rgba = rasterizeCanonicalTexture(tex.width, tex.height, {
      ...tex.raster!,
      alphaMasks: tex.raster!.alphaMasks ?? [],
    }).rgba.copy();
    const region = (dir: 'up' | 'down') => {
      const uv = node.faces[dir].uv!;
      const out: number[] = [];
      for (let y = Math.min(uv[1], uv[3]); y < Math.max(uv[1], uv[3]); y += 1)
        for (let x = Math.min(uv[0], uv[2]); x < Math.max(uv[0], uv[2]); x += 1) {
          const o = (y * tex.width + x) * 4;
          out.push(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!);
        }
      return out;
    };
    return { tex, up: region('up'), down: region('down') };
  };
  const lit = compileTex('default', false);
  assert.deepEqual(lit.up, lit.down);
  const unlit = compileTex('emissive', false);
  assert.notDeepEqual(unlit.up, unlit.down);
  const litGrain = compileTex('default', false, true);
  const litAo = compileTex('default', true, true);
  assert.ok(litAo.tex.pbr?.metallicRoughness);
  assert.ok(litAo.tex.pbr?.normal);
  assert.deepEqual(litAo.tex.pbr?.normal, litGrain.tex.pbr?.normal);
};
testLitColorGate();
