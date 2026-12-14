import assert from 'node:assert/strict';
import type { TextureAsset } from '../../src/model/texture';
import { appendQuadBounds, propFaceBounds } from '../../src/compiler/structure/mesh/faceBounds';
import { collapseStructureBatches } from '../../src/export/targets/gltf/structure/structureAtlas';

import { weldPrimitiveGeometry } from '../../src/export/targets/gltf/mesh/weldPrimitive';
import { evaluateKernel } from '../support/glslkernel';

const chart = (uvs: number[]) => ({
  layer: 'opaque' as const,
  positions: uvs.flatMap((v, i) => (i % 2 ? [v, 0] : [v])),
  normals: Array.from({ length: uvs.length / 2 }, () => [0, 0, 1]).flat(),
  uvs,
  indices: Array.from({ length: uvs.length / 2 - 2 }, (_, i) => [0, i + 1, i + 2]).flat(),
});
const pack = (texture: TextureAsset, uvs: number[]) =>
  collapseStructureBatches([], {}, [{ ...chart(uvs), texture }], 'charts').batches[0]!;

function checkEdges(texture: TextureAsset, shader: string) {
  const cap = Array.from({ length: 8 }, (_, i) => [
    0.5 + 0.5 * Math.cos((i * Math.PI) / 4),
    0.5 + 0.5 * Math.sin((i * Math.PI) / 4),
  ]).flat();
  for (const [uvs, point, fade] of [
    [[0, 0, 1, 0, 0, 1], [0.5, 0.499], 0],
    [cap, [0.85, 0.85], 0],
    [[0.5, 0, 1, 0.5, 0.5, 1, 0, 0.5], [0.74, 0.74], 0],
    [[0, 0, 1, 0, 1, 1, 0, 1], [0.5, 0.5], 1],
  ] as [number[], number[], number][]) {
    const raw = chart(uvs);
    const bounds = propFaceBounds(uvs, raw.indices);
    const packed = pack(texture, uvs);
    for (const [mesh, uv, size] of [
      [{ ...raw, pomBounds: bounds }, point, 16],
      [packed, point.map((x) => (1 + x * 16) / 32), 32],
    ] as const) {
      const welded = weldPrimitiveGeometry(mesh);
      const rect = Array.from(welded.pomBounds!);
      assert.equal(rect.length, (welded.positions.length / 3) * 4);
      for (let i = 0; i < rect.length; i += 4) {
        const face = rect.slice(i, i + 4);
        assert.equal(evaluateKernel(shader, 'ashfoxAtlasEdgeFade', [uv, face, [size, size]]), fade);
      }
    }
  }
}

export function checkChartPacking(texture: TextureAsset, shader: string) {
  checkEdges(texture, shader);
  for (const uvs of [
    [1, 0.125, 1, 0.875, 0.25, 0.875, 0.25, 0.125],
    [1, 0.125, 0.25, 0.125, 0.25, 0.875, 1, 0.875],
  ]) {
    const raw: number[] = [];
    appendQuadBounds(raw, uvs);
    const bytes = (stream: readonly number[]) => Buffer.from(Float64Array.from(stream).buffer);
    const golden = (rect: number[]) => bytes([rect, rect, rect, rect].flat());
    assert.deepEqual(bytes(raw), golden([0.25, 0.125, 1, 0.875]));
    assert.deepEqual(
      bytes(pack(texture, uvs).pomBounds),
      golden([5 / 32, 3 / 32, 17 / 32, 15 / 32]),
    );
  }
  const a = chart([0, 0, 1, 0, 0, 1]);
  const b = chart([0, 0, 1, 0, 1, 1, 0, 1]);
  const collapse = (props: readonly (ReturnType<typeof chart> & { texture?: TextureAsset })[]) =>
    collapseStructureBatches([], {}, props, 'order');
  const eligible = [
    { ...a, texture },
    { ...b, texture },
  ];
  const all = collapse(eligible);
  const none = collapse([b, a]);
  const mixed = collapse([b, eligible[0]!, a, eligible[1]!]);
  assert.equal(all.batches.length, 1);
  assert.deepEqual(all.batches[0]!.positions, [...a.positions, ...b.positions]);
  assert.deepEqual(
    none.batches.map((x) => x.positions),
    [b.positions, a.positions],
  );
  assert.deepEqual(mixed.batches, [...all.batches, ...none.batches]);
  assert.deepEqual(mixed.preEncoded, all.preEncoded);
}
