import type { WorldProduct } from '../../../../compiler/world/contract';
import { chunkLodSteps } from './worldBorder';
import type { GreedyMeshBuffers } from './worldBuffer';
import { oceanExtent, oceanPadding, outerChunkSubSteps } from './worldOceanBed';
import { buildWaterGrid, createCornerTable, resolveSharedCorner } from './worldWaterChutes';

type Point = readonly [number, number];
const empty = new Float32Array(0);

// The zero-cell grid samples only the canonical two-cell halo. Pick the reach
// containing the tile interior, so a higher river at this XZ stays separate.
const vertex = (product: WorldProduct, buf: GreedyMeshBuffers, [x, z]: Point, [cx, cz]: Point) => {
  const step = chunkLodSteps(product.heightfield)[0]!;
  const grid = buildWaterGrid(product, empty, empty, 0, x, z, step, true);
  const seed = Number(x <= cx) + 2 * Number(z <= cz);
  const c = resolveSharedCorner(grid, createCornerTable(0), 0, 0, seed);
  const index = buf.positions.length / 3;
  buf.positions.push(c.px, c.y, c.pz);
  buf.normals.push(c.nx, c.ny, c.nz);
  buf.uvs.push(c.px / 8, c.pz / 8);
  buf.uv1!.push(c.fx, c.fz);
  buf.depth!.push(c.packedDepth);
  buf.cascade!.push(c.crestMask, 0, 0);
  return index;
};

const nextStep = (product: WorldProduct, x: number, z: number) => {
  const hf = product.heightfield;
  const tile = (v: number) => Math.floor((v + hf.size / 2) / hf.chunkSize);
  if (Math.max(Math.abs(x), Math.abs(z)) < hf.size / 2) return chunkLodSteps(hf)[0]!;
  return hf.chunkSize / outerChunkSubSteps(tile(x), tile(z), hf.chunksPerAxis, hf.chunkSize);
};

const edge = (
  product: WorldProduct,
  ring: Point[],
  [x, z]: Point,
  [dx, dz]: Point,
  step: number,
) => {
  const across = nextStep(product, x + (dx * step) / 2 - dz * 0.5, z + (dz * step) / 2 + dx * 0.5);
  const count = Math.max(1, Math.round(step / across));
  for (let i = 0; i < count; i++)
    ring.push([x + (dx * step * i) / count, z + (dz * step * i) / count]);
};

export const appendOceanTile = (
  product: WorldProduct,
  buf: GreedyMeshBuffers,
  x: number,
  z: number,
  step: number,
) => {
  const ring: Point[] = [];
  edge(product, ring, [x, z], [0, 1], step);
  edge(product, ring, [x, z + step], [1, 0], step);
  edge(product, ring, [x + step, z + step], [0, -1], step);
  edge(product, ring, [x + step, z], [-1, 0], step);
  const centre: Point = [x + step / 2, z + step / 2];
  const ids = ring.map((p) => vertex(product, buf, p, centre));
  if (ids.length === 4) {
    buf.indices.push(ids[0]!, ids[1]!, ids[2]!, ids[0]!, ids[2]!, ids[3]!);
    return;
  }
  const mid = vertex(product, buf, centre, centre);
  ids.forEach((v, i) => buf.indices.push(mid, v, ids[(i + 1) % ids.length]!));
};

// The last virtual ring has one column per tile. Extend every edge to
// the same scaled square so the four corner rays meet without overlap.
export const appendOceanExtension = (product: WorldProduct, buf: GreedyMeshBuffers) => {
  if (product.source.terrain.edge !== 'ocean') return;
  const hf = product.heightfield;
  const r = oceanExtent(hf);
  const side = hf.chunksPerAxis + 2 * oceanPadding(hf);
  const scale = Math.max(4200, r + 2048) / r;
  const ids: number[] = [];
  for (const [dx, dz] of [
    [0, 1],
    [1, 0],
    [0, -1],
    [-1, 0],
  ] as const) {
    for (let i = 0; i < side; i++) {
      const u = i * hf.chunkSize - r;
      const x = dx * u - dz * r;
      const z = dz * u + dx * r;
      const far: Point = [x * scale, z * scale];
      ids.push(vertex(product, buf, [x, z], far), vertex(product, buf, far, far));
    }
  }
  for (let i = 0; i < ids.length; i += 2) {
    const j = (i + 2) % ids.length;
    buf.indices.push(ids[i]!, ids[i + 1]!, ids[j + 1]!, ids[i]!, ids[j + 1]!, ids[j]!);
  }
};
