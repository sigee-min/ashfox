import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { compileGltfPrimitive } from '../../src/export/targets/gltf/mesh/primitive';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { voxelKey } from '../../src/export/targets/gltf/world/worldPropGrid';
import {
  meshVoxelGrid,
  type PropGeometry,
} from '../../src/export/targets/gltf/world/worldPropVoxels';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { VOXEL_AO_CURVE, aoQuadFlip, voxelAoLevel } from '../../src/math/voxelAo';
import type { StructureGrid } from '../../src/compiler/structure/contract';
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

// 3. A lone voxel: every face carries the same linear albedo (no baked per-face tone, no AO).
const grey = srgb(0.5, 0.5, 0.5);
const lone = meshVoxelGrid({
  size: 1,
  cells: new Map([[voxelKey(0, 1, 0), grey]]),
}).trunk;
assert.equal(lone.positions.length / 3, 24, 'a floating voxel emits six quads');
assert.equal(lone.colors.stride, 4);
for (let v = 0; v < 24; v += 1) {
  for (const c of vertexRgb(lone, v)) close(c, srgbChannelToLinear(0.5), 1e-9, `vertex ${v}`);
  assert.equal(lone.colors.values[v * 4 + 3], 1);
}

// 4. A voxel beside a neighbour: the shared-edge corners of the top face are occluded by the
// shared AO kernel, the far corners are not, and side faces are not tinted by direction.
const pair = meshVoxelGrid({
  size: 1,
  cells: new Map([
    [voxelKey(0, 0, 0), grey],
    [voxelKey(1, 1, 0), grey],
  ]),
}).trunk;
const albedo = srgbChannelToLinear(0.5);
const topOfLower: number[] = [];
for (let v = 0; v < pair.positions.length / 3; v += 1) {
  const [x, y] = [pair.positions[v * 3]!, pair.positions[v * 3 + 1]!];
  if (pair.normals[v * 3 + 1] === 1 && y === 1 && x < 1) topOfLower.push(v);
}
assert.equal(topOfLower.length, 4);
const levels = topOfLower.map((v) => vertexRgb(pair, v)[0]! / albedo).sort((a, b) => a - b);
close(levels[0]!, VOXEL_AO_CURVE[1], 1e-9, 'occluded edge corner');
close(levels[1]!, VOXEL_AO_CURVE[1], 1e-9, 'occluded edge corner');
close(levels[2]!, 1, 1e-9, 'open corner');
close(levels[3]!, 1, 1e-9, 'open corner');
const sideFactors = new Set<number>();
for (let v = 0; v < pair.positions.length / 3; v += 1) {
  if (pair.normals[v * 3 + 1] !== 0) continue;
  sideFactors.add(Math.round((vertexRgb(pair, v)[0]! / albedo) * 1e6) / 1e6);
}
for (const factor of sideFactors) {
  assert.ok(
    VOXEL_AO_CURVE.some((ao) => Math.abs(ao - factor) < 1e-6),
    `side face factor ${factor} must be an AO level, not a directional tone`,
  );
}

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
  dataVersion: 3955,
  density: 1,
  seed: 1,
  size: [gw, gh, gd],
  states: ['minecraft:air', 'minecraft:stone', 'minecraft:lantern'],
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
const built = computeStructureLighting(loneGrid, descs);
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
