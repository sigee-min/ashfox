import assert from 'node:assert/strict';

import { boxRegions, boxSurfacePoint } from '../../../src/compiler/program/asset/texture/raster';
import { compileGltfCubePrimitiveData } from '../../../src/export/targets/gltf/mesh/cube';
import {
  FACE_UV_WEIGHTS,
  buildPrimitivePolygons,
  cubeFaceCorners,
  type CubeNode,
  type CylinderNode,
  type ProjectDocument,
  type Vec3,
  type WedgeNode,
} from '../../../src/model';
import { cylinderTexelToLocal } from '../../../src/model/cylinderLayout';
import { faceTexelToLocal } from '../../../src/model/faceTexel';

const close = (
  actual: readonly number[],
  expected: readonly number[],
  eps: number,
  label: string,
) =>
  assert.ok(
    actual.every((value, index) => Math.abs(value - expected[index]!) <= eps),
    `${label}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
  );

const DIRECTIONS = ['north', 'south', 'east', 'west', 'up', 'down'] as const;

// R3-1: every painter rect corner lands on the glTF vertex that carries that UV corner.
for (const density of [1, 2] as const) {
  const size: [number, number, number] = [3, 2, 5];
  const regions = boxRegions(size, density)!;
  for (const region of regions) {
    const corners = cubeFaceCorners(region.direction!, [0, 0, 0], size);
    FACE_UV_WEIGHTS.forEach(([s, t], index) => {
      const point = boxSurfacePoint(region, s * region.width - 0.5, t * region.height - 0.5);
      close(point, corners[index]!, 1e-9, `${region.direction} corner ${index}`);
    });
  }
}

// R3-1 end to end: the glTF exporter's vertices agree with the painter at every UV corner.
{
  const size: [number, number, number] = [3, 2, 5];
  const regions = boxRegions(size, 1)!;
  const texture = { id: 'tex', width: 16, height: 16 };
  const faces = Object.fromEntries(
    regions.map((region) => [
      region.direction!,
      {
        enabled: true,
        textureId: 'tex',
        uv: [region.x, region.y, region.x + region.width, region.y + region.height],
        rotation: 0,
      },
    ]),
  );
  const cube = {
    id: 'c',
    kind: 'cube',
    name: 'c',
    parentId: null,
    geometryMode: 'axis-box',
    bounds: { from: [0, 0, 0], to: size },
    transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], pivot: [0, 0, 0] },
    visible: true,
    inflate: 0,
    mirror: false,
    boxUv: false,
    faces,
  } as unknown as CubeNode;
  const document = { textures: { tex: texture } } as unknown as ProjectDocument;
  const primitives = compileGltfCubePrimitiveData(document, cube, {
    unitScale: 1,
    materialByTextureId: new Map(),
  } as never);
  assert.equal(primitives.length, 6);
  primitives.forEach((primitive, faceIndex) => {
    const region = regions.find((entry) => entry.direction === DIRECTIONS[faceIndex])!;
    for (let vertex = 0; vertex < 4; vertex += 1) {
      const u = primitive.uvs![vertex * 2]! * texture.width - region.x;
      const v = primitive.uvs![vertex * 2 + 1]! * texture.height - region.y;
      const corner = [Math.round(u), Math.round(v)];
      const painted = boxSurfacePoint(region, corner[0]! - 0.5, corner[1]! - 0.5);
      close(
        painted,
        Array.from(primitive.positions).slice(vertex * 3, vertex * 3 + 3),
        1e-6,
        `${region.direction} glTF vertex ${vertex}`,
      );
    }
  });
}

// R3-2: wedge UV weights are the projection of each vertex onto its face rect, for all slopes.
const onFace = (direction: (typeof DIRECTIONS)[number], from: Vec3, to: Vec3, point: Vec3) => {
  const fixed =
    direction === 'east' || direction === 'west'
      ? 0
      : direction === 'up' || direction === 'down'
        ? 1
        : 2;
  const plane = direction === 'east' || direction === 'up' || direction === 'south' ? to : from;
  const out: [number, number, number] = [point[0], point[1], point[2]];
  out[fixed] = plane[fixed]!;
  return out;
};
for (const slope of ['north', 'south', 'east', 'west'] as const) {
  const from: Vec3 = [-1, 0, 2];
  const to: Vec3 = [1, 3, 8];
  const wedge = {
    kind: 'wedge',
    bounds: { from, to },
    slope,
    inflate: 0,
  } as unknown as WedgeNode;
  for (const polygon of buildPrimitivePolygons(wedge)) {
    polygon.vertices.forEach((vertex, index) => {
      const [s, t] = polygon.uvWeights[index]!;
      assert.ok(s >= 0 && s <= 1 && t >= 0 && t <= 1, `${slope}/${polygon.direction} weight`);
      close(
        faceTexelToLocal(polygon.direction, from, to, s, t),
        onFace(polygon.direction, from, to, vertex),
        1e-9,
        `${slope}/${polygon.direction} vertex ${index}`,
      );
    });
  }
}
{
  // The triangular west face of a north-sloped wedge keeps its right angle at the bottom left.
  const wedge = {
    kind: 'wedge',
    bounds: { from: [0, 0, 0], to: [2, 2, 4] },
    slope: 'north',
    inflate: 0,
  } as unknown as WedgeNode;
  const west = buildPrimitivePolygons(wedge).find((polygon) => polygon.direction === 'west')!;
  assert.deepEqual(west.uvWeights, [
    [0, 1],
    [1, 1],
    [1, 0],
  ]);
}

// R3-3: cylinder UVs follow the shared axis-aware layout; each barrel face spans its full rect.
for (const axis of ['x', 'y', 'z'] as const) {
  for (const sides of [6, 8, 12] as const) {
    for (const [radius, radiusTop] of [
      [1.5, 1.5],
      [2, 0],
      [0, 1],
    ] as const) {
      const shape = { origin: [1, -2, 3] as Vec3, radius, radiusTop, height: 4, sides, axis };
      const cylinder = { kind: 'cylinder', ...shape } as unknown as CylinderNode;
      const spans = new Map<string, number[]>();
      for (const polygon of buildPrimitivePolygons(cylinder)) {
        polygon.vertices.forEach((vertex, index) => {
          const [s, t] = polygon.uvWeights[index]!;
          const label = `${axis}/${sides}/${radius}-${radiusTop}/${polygon.direction}`;
          const mapped = cylinderTexelToLocal(shape, polygon.direction, s, t).point;
          close(mapped, vertex, 1e-9, `${label} vertex ${index}`);
          if (polygon.direction !== 'up' && polygon.direction !== 'down') {
            spans.set(polygon.direction, [...(spans.get(polygon.direction) ?? []), s]);
          }
        });
      }
      for (const direction of ['north', 'south', 'east', 'west']) {
        const values = spans.get(direction)!;
        close(
          [Math.min(...values), Math.max(...values)],
          [0, 1],
          1e-9,
          `${axis} ${direction} span`,
        );
      }
    }
  }
}
