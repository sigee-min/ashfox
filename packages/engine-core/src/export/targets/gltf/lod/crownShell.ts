import { consumeGreedyRectangle } from '../../../../math/greedyRectangle';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import { DIRS6 } from '../../../../compiler/structure/spatial';

/** The unit cell faces each quad covers, by the plane and the tile corners it shows. */
const unitFaces = (batch: StructureBakedBatch) => {
  const groups = new Map<string, [number, number][]>();
  const { positions, normals, uvs } = batch;
  for (let q = 0; q < positions.length / 12; q += 1) {
    const dir = DIRS6.find((d) =>
      CUBE_FACE_FRAMES[d].normal.every((n, i) => n === normals[q * 12 + i]),
    )!;
    const [axis, u, v] = CUBE_FACE_FRAMES[dir].axes;
    const span = (a: number) => [0, 1, 2, 3].map((c) => positions[q * 12 + c * 3 + a]!);
    const us = span(u);
    const vs = span(v);
    const key = [dir, positions[q * 12 + axis], ...Array.from(uvs.slice(q * 8, q * 8 + 8))].join();
    let cells = groups.get(key);
    if (!cells) groups.set(key, (cells = []));
    for (let b = Math.min(...vs); b < Math.max(...vs); b += 1)
      for (let a = Math.min(...us); a < Math.max(...us); a += 1) cells.push([a, b]);
  }
  return groups;
};

const rectangles = (cells: readonly [number, number][]): number => {
  const a0 = Math.min(...cells.map(([a]) => a));
  const b0 = Math.min(...cells.map(([, b]) => b));
  const width = Math.max(...cells.map(([a]) => a)) - a0 + 1;
  const height = Math.max(...cells.map(([, b]) => b)) - b0 + 1;
  const mask = new Int32Array(width * height);
  for (const [a, b] of cells) mask[(b - b0) * width + a - a0] = 1;
  let count = 0;
  for (let i = 0; i < mask.length; i += 1) {
    if (!mask[i]) continue;
    const x = i % width;
    const y = Math.floor(i / width);
    consumeGreedyRectangle(mask, width, i, Math.min(255, width - x), Math.min(255, height - y));
    count += 1;
  }
  return count;
};

/**
 * Triangles of the crown shell both tiers draw, derived from the exposed faces of the near
 * geometry alone. The shell must cover exactly those faces in exactly that many rectangles.
 */
export const crownShellTriangles = (
  near: StructureBakedBatch,
  shell: StructureBakedBatch,
): number => {
  const exposed = unitFaces(near);
  const triangles = [...exposed.values()].reduce((sum, cells) => sum + rectangles(cells) * 2, 0);
  const faces = (groups: ReturnType<typeof unitFaces>) =>
    [...groups].flatMap(([key, cells]) => cells.map((cell) => `${key}:${cell}`)).sort();
  if (
    shell.indices.length / 3 !== triangles ||
    faces(unitFaces(shell)).join('|') !== faces(exposed).join('|')
  )
    throw new Error('The crown shell differs from the exposed faces of the near crown.');
  return triangles;
};
