import type { Vec3 } from '../../../model/identity';
import type { WorldHeightfield } from '../contract';
import { roundPoint } from './ambientShared';

export interface ShoreMasks {
  readonly lakeMask: Uint8Array;
  readonly oceanMask: Uint8Array;
}

type ShoreKind = 'lake' | 'oceanShore';
type ShorePath = {
  readonly kind: ShoreKind;
  readonly points: readonly Vec3[];
  readonly seed: string;
};
type Edge = { readonly from: number; readonly to: number; readonly level: number };
type EdgeBuckets = Map<string, Edge[]>;

const SIDES = [
  { dx: 0, dz: -1, x: -1, z: -1, endX: 1, endZ: -1 },
  { dx: 1, dz: 0, x: 1, z: -1, endX: 1, endZ: 1 },
  { dx: 0, dz: 1, x: 1, z: 1, endX: -1, endZ: 1 },
  { dx: -1, dz: 0, x: -1, z: 1, endX: -1, endZ: -1 },
] as const;

const appendShoreEdges = (
  hf: WorldHeightfield,
  mask: Uint8Array,
  x: number,
  z: number,
  level: number,
  buckets: EdgeBuckets,
): void => {
  const n = hf.gridSize;
  const stride = n * 2 + 1;
  for (const side of SIDES) {
    const nx = x + side.dx;
    const nz = z + side.dz;
    if (nx < 0 || nz < 0 || nx >= n || nz >= n || mask[nz * n + nx]) continue;
    // Work in half-cell coordinates so adjacent shore edges share exact endpoints.
    const sx = x * 2 + 1;
    const sz = z * 2 + 1;
    const from = (sz + side.z) * stride + sx + side.x;
    const to = (sz + side.endZ) * stride + sx + side.endX;
    const cx = Math.min(hf.chunksPerAxis - 1, Math.floor(x / hf.chunkQuads));
    const cz = Math.min(hf.chunksPerAxis - 1, Math.floor(z / hf.chunkQuads));
    const key = `${cx}_${cz}`;
    const edges = buckets.get(key) ?? [];
    edges.push({ from, to, level });
    buckets.set(key, edges);
  }
};

const nextEdge = (
  outgoing: ReadonlyMap<number, readonly Edge[]>,
  used: ReadonlySet<Edge>,
  point: number,
): Edge | undefined => outgoing.get(point)?.find((edge) => !used.has(edge));

const shorePoint = (hf: WorldHeightfield, point: number, level: number): Vec3 => {
  const stride = hf.gridSize * 2 + 1;
  const coord = (v: number) =>
    Math.max(-hf.size / 2, Math.min(hf.size / 2, ((v - 1) * hf.cellSize) / 2 - hf.size / 2));
  return roundPoint([coord(point % stride), level, coord(Math.floor(point / stride))]);
};

const traceEdges = (hf: WorldHeightfield, edges: readonly Edge[]): readonly (readonly Vec3[])[] => {
  const outgoing = new Map<number, Edge[]>();
  const incoming = new Set(edges.map(({ to }) => to));
  for (const edge of edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  const used = new Set<Edge>();
  const paths: Vec3[][] = [];
  // Start open paths at chunk boundaries before tracing closed loops.
  const starts = [...edges.filter(({ from }) => !incoming.has(from)), ...edges];
  for (const start of starts) {
    if (used.has(start)) continue;
    const points = [shorePoint(hf, start.from, start.level)];
    for (let edge: Edge | undefined = start; edge; edge = nextEdge(outgoing, used, edge.to)) {
      used.add(edge);
      points.push(shorePoint(hf, edge.to, edge.level));
    }
    paths.push(points);
  }
  return paths;
};

export const collectShorePaths = (
  hf: WorldHeightfield,
  masks: ShoreMasks,
): readonly ShorePath[] => {
  const lakeEdges: EdgeBuckets = new Map();
  const oceanEdges: EdgeBuckets = new Map();
  const n = hf.gridSize;
  for (let i = 0; i < Math.max(masks.lakeMask.length, masks.oceanMask.length); i += 1) {
    if (masks.lakeMask[i])
      appendShoreEdges(hf, masks.lakeMask, i % n, Math.floor(i / n), hf.waterLevel[i]!, lakeEdges);
    if (masks.oceanMask[i])
      appendShoreEdges(hf, masks.oceanMask, i % n, Math.floor(i / n), hf.seaLevel, oceanEdges);
  }
  const paths: ShorePath[] = [];
  const byKind = [
    ['lake', lakeEdges],
    ['oceanShore', oceanEdges],
  ] as const;
  for (const [kind, buckets] of byKind) {
    for (const [chunk, edges] of buckets) {
      traceEdges(hf, edges).forEach((points, i) =>
        paths.push({ kind, points, seed: `water_${kind}_${chunk}_${i}` }),
      );
    }
  }
  return paths;
};
