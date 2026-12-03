import assert from 'node:assert/strict';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { compileGltfPrimitive } from '../../src/export/targets/gltf/mesh/primitive';
import {
  buildProceduralPropGeometry,
  meshVoxelGrid,
  type PropGeometry,
} from '../../src/export/targets/gltf/world/worldPropVoxels';
import { VOXEL_AO_CURVE, aoQuadFlip, voxelAoLevel } from '../../src/math/voxelAo';
import { samplePropLightRgb } from '../../src/compiler/structure/mesh/lighting';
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
const lone = meshVoxelGrid({ size: 1, cells: new Map([['0,1,0', grey]]) });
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
    ['0,0,0', grey],
    ['1,1,0', grey],
  ]),
});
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

// 5. COLOR_0 bytes are linear: sRGB 0.5 grey quantizes to 55, not 128.
const writer = new GltfBinaryWriter(false);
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

// 6. Procedural props emit one in-range linear color per vertex.
const oak = buildProceduralPropGeometry('oak_tree');
assert.equal(oak.colors.values.length / oak.colors.stride, oak.positions.length / 3);
for (let i = 0; i < oak.colors.values.length; i += 1) {
  const value = oak.colors.values[i]!;
  assert.ok(value >= 0 && value <= 1, `channel ${i} in range`);
}

// 7. Structure light and shade stay linear: no transfer function on the way out.
const shadeOut = new Array<number>(3);
writeVertexShade(shadeOut, 0, 1, 1, 1, 3);
assert.deepEqual(shadeOut, [0.4, 0.4, 0.4]);
writeVertexShade(shadeOut, 0, 0.5, 0.25, 0.125, 0);
assert.deepEqual(shadeOut, [0.5, 0.25, 0.125]);
const lightField = {
  size: [1, 1, 1] as const,
  sky: Uint8Array.of(255),
  blockR: Uint8Array.of(0),
  blockG: Uint8Array.of(0),
  blockB: Uint8Array.of(0),
};
assert.deepEqual(samplePropLightRgb(lightField, 5, 0, 0), [1, 1, 1]);
assert.deepEqual(samplePropLightRgb(lightField, 0, -1, 0), [0.35, 0.35, 0.38]);
const skyLit = samplePropLightRgb(lightField, 0, 0, 0);
close(skyLit[0], 0.99 * 0.92, 1e-9, 'sky-lit red is linear');
close(skyLit[1], 0.99 * 0.95, 1e-9, 'sky-lit green is linear');
assert.equal(skyLit[2], 1);
