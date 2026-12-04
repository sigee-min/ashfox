/**
 * Block-grid gate metrics (terrain design G1-G3) over decoded chunk meshes. Every metric is a
 * plain count so worldblock.test.ts can lock it at zero or ratchet it against a recorded value.
 */
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  ATLAS_SLOT_ALBEDO,
  ATLAS_TILE_UV_RECTS,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  BIOME_TILE_IDX,
  DEFAULT_BIOME_IDX,
  resolveTerrainOrRoadCell,
} from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { topQuadHashMismatch } from './blockhash';
import { sideQuadMismatch } from './blockside';
import { mm, triangleRect, vec, weldKey, type BlockMesh, type FaceRect } from './blockglb';

const UV_EPS = 1e-5;
const POS_EPS = 1e-4;

const sub = (a: readonly number[], b: readonly number[]): number[] => a.map((v, i) => v - b[i]!);
const dot = (a: readonly number[], b: readonly number[]): number =>
  a.reduce((s, v, i) => s + v * b[i]!, 0);
const cross = (a: readonly number[], b: readonly number[]): number[] => [
  a[1]! * b[2]! - a[2]! * b[1]!,
  a[2]! * b[0]! - a[0]! * b[2]!,
  a[0]! * b[1]! - a[1]! * b[0]!,
];

/** G2: counts triangles whose winding, normal, or tangent frame disagrees with the geometry. */
export const frameViolations = (mesh: BlockMesh): number => {
  let bad = 0;
  for (let t = 0; t < mesh.indices.length / 3; t += 1) {
    const ids = [0, 1, 2].map((k) => mesh.indices[t * 3 + k]!);
    const p = ids.map((v) => vec(mesh.positions, v, 3));
    const e1 = sub(p[1]!, p[0]!);
    const e2 = sub(p[2]!, p[0]!);
    const face = cross(e1, e2);
    if (Math.hypot(...face) < 1e-9) continue;
    const uv = ids.map((v) => vec(mesh.uvs, v, 2));
    const [du1, dv1] = sub(uv[1]!, uv[0]!);
    const [du2, dv2] = sub(uv[2]!, uv[0]!);
    const det = du1! * dv2! - du2! * dv1!;
    const triT = e1.map((v, c) => (v * dv2! - e2[c]! * dv1!) / det);
    const triB = e2.map((v, c) => (v * du1! - e1[c]! * du2!) / det);
    for (const v of ids) {
      const n = vec(mesh.normals, v, 3);
      if (Math.abs(Math.hypot(...n) - 1) > 1e-3 || dot(face, n) <= 0) bad += 1;
      if (!mesh.tangents || Math.abs(det) < 1e-12) continue;
      const tw = vec(mesh.tangents, v, 4);
      // NaN: a merged primitive that ships no tangents (the coarse-LOD macro tops).
      if (Number.isNaN(tw[0]!)) continue;
      const tan = tw.slice(0, 3);
      // glTF normal maps are OpenGL +Y (image-up = -dP/dv), so bitangent matches -triB.
      const handed = -dot(cross(n, tan), triB) * tw[3]!;
      if (Math.abs(Math.hypot(...tan) - 1) > 1e-2 || Math.abs(dot(tan, n)) > 1e-2) bad += 1;
      else if (Math.abs(Math.abs(tw[3]!) - 1) > 1e-3 || dot(tan, triT) <= 0 || handed <= 0)
        bad += 1;
    }
  }
  return bad;
};

/**
 * Independent surface classifier: albedo slot (tile plus baked biome albedo, before the hashed
 * variant) of the 1 m top block at integer height `y` whose centre is (wx, wz).
 */
export const blockTileAt = (product: WorldProduct, wx: number, wz: number, y: number): number => {
  const hf = product.heightfield;
  const maxGrid = hf.gridSize - 1;
  const grid = (w: number) =>
    Math.min(maxGrid, Math.max(0, Math.round((w + hf.size * 0.5) / hf.cellSize)));
  const idx = grid(wz) * hf.gridSize + grid(wx);
  const raw = hf.biomes[idx]!;
  const biome = raw < BIOME_TILE_IDX.length ? raw : DEFAULT_BIOME_IDX;
  const block = { wx, wz, y, seed: product.source.terrain.seed };
  return resolveTerrainOrRoadCell(biome, hf.roadMask[idx]!, hf.roadSurface[idx]!, block).slotIdx;
};

const tileOfUv = (u: number, v: number): number => {
  for (let t = 0; t < ATLAS_TILE_UV_RECTS.length / 4; t += 1) {
    const [u0, v0, u1, v1] = [0, 1, 2, 3].map((k) => ATLAS_TILE_UV_RECTS[t * 4 + k]!);
    if (u >= u0! - UV_EPS && u <= u1! + UV_EPS && v >= v0! - UV_EPS && v <= v1! + UV_EPS) return t;
  }
  return -1;
};

const isInt = (v: number): boolean => Math.abs(v - Math.round(v)) < POS_EPS;

const isUnitBlockFace = (r: FaceRect): boolean => {
  const ext = [0, 1, 2].map((c) => r.max[c]! - r.min[c]!);
  const onGrid = [0, 1, 2].every((c) => isInt(r.min[c]!) && isInt(r.max[c]!));
  return onGrid && ext.every((e, c) => (c === r.axis ? true : Math.abs(e - 1) < POS_EPS));
};

/** Slot corner index (0..3 as u0v0, u1v0, u1v1, u0v1) of a uv, or -1 when off the inner rect. */
const slotCorner = (tile: number, u: number, v: number): number => {
  const [u0, v0, u1, v1] = [0, 1, 2, 3].map((k) => ATLAS_TILE_UV_RECTS[tile * 4 + k]!);
  const hiU = Math.abs(u - u1!) < UV_EPS;
  const hiV = Math.abs(v - v1!) < UV_EPS;
  if (!hiU && Math.abs(u - u0!) >= UV_EPS) return -1;
  if (!hiV && Math.abs(v - v0!) >= UV_EPS) return -1;
  return hiV ? (hiU ? 2 : 3) : hiU ? 1 : 0;
};

export interface BlockMappingReport {
  /** Triangles left without a rectangle partner, counted in pairs (non-quad faces). */
  readonly nonQuads: number;
  /** Quads that are not exactly one 1 m block face on the integer world grid. */
  readonly nonUnitFaces: number;
  /** Quads whose UVs are not the four corners of one atlas slot's inner rect (any dihedral). */
  readonly uvOffSlot: number;
  /** 1 m top-face cells whose rendered tile differs from the independent classifier. */
  readonly tileMismatchCells: number;
  /** Top quads whose variant slot or orientation differs from the world block hash. */
  readonly hashMismatch: number;
  /** Unit wall quads whose tile differs from the layer-depth rule under the column's top tile. */
  readonly sideTileMismatch: number;
  /** Unit wall quads whose variant slot or U mirror differs from the world block hash. */
  readonly sideHashMismatch: number;
}

const triVerts = (mesh: BlockMesh, t: number): number[] =>
  [0, 1, 2].map((k) => mesh.indices[t * 3 + k]!);

const sameRect = (a: FaceRect | null, b: FaceRect | null): boolean =>
  !!a && !!b && [0, 1, 2].every((c) => a.min[c] === b.min[c] && a.max[c] === b.max[c]);

/**
 * Pairs triangles into quads by their shared diagonal (both halves of one rectangle share a bbox).
 * The exporter welds vertices and cache-orders triangles, so the halves need not be adjacent.
 */
const pairQuads = (mesh: BlockMesh): { quads: [number, number][]; unpaired: number } => {
  const triCount = mesh.indices.length / 3;
  const byEdge = new Map<string, number[]>();
  for (let t = 0; t < triCount; t += 1) {
    const [a, b, c] = triVerts(mesh, t);
    for (const [p, q] of [
      [a!, b!],
      [b!, c!],
      [c!, a!],
    ]) {
      const key = p! < q! ? `${p}_${q}` : `${q}_${p}`;
      byEdge.set(key, [...(byEdge.get(key) ?? []), t]);
    }
  }
  const paired = new Uint8Array(triCount);
  const quads: [number, number][] = [];
  for (const tris of byEdge.values()) {
    for (const t of tris) {
      if (paired[t]) continue;
      const u = tris.find(
        (o) =>
          o !== t &&
          !paired[o] &&
          new Set([...triVerts(mesh, t), ...triVerts(mesh, o)]).size === 4 &&
          sameRect(triangleRect(mesh, t), triangleRect(mesh, o)),
      );
      if (u === undefined) continue;
      paired[t] = 1;
      paired[u] = 1;
      quads.push([t, u]);
    }
  }
  return { quads, unpaired: triCount - quads.length * 2 };
};

const quadCorners = (mesh: BlockMesh, [t, u]: readonly [number, number]): number[] => {
  const a = triVerts(mesh, t);
  const b = triVerts(mesh, u);
  const shared = a.filter((v) => b.includes(v));
  const others = [...a, ...b].filter((v) => !shared.includes(v));
  return [shared[0]!, others[0]!, shared[1]!, others[1]!];
};

const uvOnSlot = (mesh: BlockMesh, corners: readonly number[], tile: number): boolean => {
  if (tile < 0) return false;
  const slots = corners.map((v) => slotCorner(tile, mesh.uvs[v * 2]!, mesh.uvs[v * 2 + 1]!));
  if (slots.some((s) => s < 0) || new Set(slots).size !== 4) return false;
  return (slots[0]! + 2) % 4 === slots[2]! && (slots[1]! + 2) % 4 === slots[3]!;
};

const countTileMismatch = (product: WorldProduct, r: FaceRect, slot: number): number => {
  const tile = ATLAS_SLOT_ALBEDO[slot] ?? -1;
  const y = Math.round(r.max[1]) - 1;
  let bad = 0;
  for (let x = Math.round(r.min[0]); x < Math.round(r.max[0]); x += 1) {
    for (let z = Math.round(r.min[2]); z < Math.round(r.max[2]); z += 1) {
      if (blockTileAt(product, x + 0.5, z + 0.5, y) !== tile) bad += 1;
    }
  }
  return bad;
};

/** G1: per-block mapping counts for one LOD0 terrain primitive whose top tiles span `tileM`. */
export const blockMapping = (
  product: WorldProduct,
  mesh: BlockMesh,
  tileM: number,
  seen?: Set<string>,
): BlockMappingReport => {
  const { quads, unpaired } = pairQuads(mesh);
  const nonQuads = Math.ceil(unpaired / 2);
  let [nonUnitFaces, uvOffSlot, tileMismatchCells, hashMismatch] = [0, 0, 0, 0];
  let [sideTileMismatch, sideHashMismatch] = [0, 0];
  const faces = quads.map((pair) => {
    const corners = quadCorners(mesh, pair);
    const rect = triangleRect(mesh, pair[0])!;
    const cu = corners.reduce((s, v) => s + mesh.uvs[v * 2]!, 0) / 4;
    const cv = corners.reduce((s, v) => s + mesh.uvs[v * 2 + 1]!, 0) / 4;
    return { corners, rect, tile: tileOfUv(cu, cv), unit: isUnitBlockFace(rect) };
  });
  const tops = new Map<string, number>();
  for (const f of faces)
    if (f.unit && f.rect.up)
      tops.set(`${Math.round(f.rect.min[0])},${Math.round(f.rect.min[2])}`, f.rect.max[1]);
  const topOf = (x: number, z: number) => tops.get(`${x},${z}`);
  for (const { corners, rect, tile, unit } of faces) {
    if (!unit) nonUnitFaces += 1;
    if (!uvOnSlot(mesh, corners, tile)) uvOffSlot += 1;
    if (rect.up)
      hashMismatch += topQuadHashMismatch(product, mesh, corners, rect, tile, tileM, seen);
    if (unit && rect.axis !== 1) {
      const side = sideQuadMismatch(product, mesh, corners, rect, tile, topOf, seen);
      sideTileMismatch += side.tile;
      sideHashMismatch += side.hash;
    }
    if (
      rect.up &&
      isInt(rect.min[0]) &&
      isInt(rect.max[0]) &&
      isInt(rect.min[2]) &&
      isInt(rect.max[2])
    )
      tileMismatchCells += countTileMismatch(product, rect, tile);
  }
  return {
    nonQuads,
    nonUnitFaces,
    uvOffSlot,
    tileMismatchCells,
    hashMismatch,
    sideTileMismatch,
    sideHashMismatch,
  };
};

export interface ClosureReport {
  /** Welded vertices lying strictly inside an axis-aligned edge of another face. */
  readonly tVertices: number;
  /** Welded edges shared by more than two triangles. */
  readonly nonManifoldEdges: number;
  /** Metres of horizontal edge covered by one face only and by no other face (visible cracks). */
  readonly openEdgeM: number;
}

type Edge = readonly [number, number];

const edgeAxis = (mesh: BlockMesh, [a, b]: Edge): number => {
  const d = [0, 1, 2].filter(
    (c) => Math.abs(mesh.positions[a * 3 + c]! - mesh.positions[b * 3 + c]!) > POS_EPS,
  );
  return d.length === 1 ? d[0]! : -1;
};

const lineKey = (axis: number, p: readonly number[]): string =>
  `${axis}|${[0, 1, 2].map((c) => (c === axis ? '*' : mm(p[c]!))).join(',')}`;

const triEdges = (mesh: BlockMesh, t: number): Edge[] => {
  const [a, b, c] = [0, 1, 2].map((k) => mesh.indices[t * 3 + k]!);
  return [
    [a!, b!],
    [b!, c!],
    [c!, a!],
  ];
};

/** Per axis-aligned line, the sorted mm coordinates of every welded vertex on it. */
const indexLines = (mesh: BlockMesh): Map<string, number[]> => {
  const lines = new Map<string, Set<number>>();
  for (let v = 0; v < mesh.positions.length / 3; v += 1) {
    const p = vec(mesh.positions, v, 3);
    for (let axis = 0; axis < 3; axis += 1) {
      const key = lineKey(axis, p);
      const set = lines.get(key) ?? new Set<number>();
      set.add(mm(p[axis]!));
      lines.set(key, set);
    }
  }
  return new Map([...lines].map(([k, s]) => [k, [...s].sort((x, y) => x - y)]));
};

interface Segment {
  readonly key: string;
  readonly axis: number;
  readonly p: readonly number[];
  readonly lo: number;
  readonly hi: number;
  readonly rect: FaceRect;
}

const splitEdge = (
  mesh: BlockMesh,
  edge: Edge,
  axis: number,
  lines: Map<string, number[]>,
  tVerts: Set<string>,
): { readonly cuts: number[]; readonly p: number[] } => {
  const p = vec(mesh.positions, edge[0], 3);
  const a = mm(p[axis]!);
  const b = mm(mesh.positions[edge[1] * 3 + axis]!);
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const inner = (lines.get(lineKey(axis, p)) ?? []).filter((c) => c > lo && c < hi);
  for (const c of inner) {
    const q = [...p];
    q[axis] = c / 1000;
    tVerts.add(weldKey(q[0]!, q[1]!, q[2]!));
  }
  return { cuts: [lo, ...inner, hi], p };
};

const rectContains = (r: FaceRect, s: Segment): boolean => {
  for (let c = 0; c < 3; c += 1) {
    const [lo, hi] = c === s.axis ? [s.lo / 1000, s.hi / 1000] : [s.p[c]!, s.p[c]!];
    if (lo < r.min[c]! - POS_EPS || hi > r.max[c]! + POS_EPS) return false;
  }
  return true;
};

const isExcludedOpen = (
  s: Segment,
  bounds: readonly [number, number, number, number],
  byPlane: Map<string, FaceRect[]>,
): boolean => {
  const [x0, z0, x1, z1] = bounds;
  const across = s.axis === 0 ? 2 : 0;
  const v = s.p[across]!;
  const border = across === 0 ? [x0, x1] : [z0, z1];
  if (border.some((b) => Math.abs(v - b) < POS_EPS)) return true;
  if (s.rect.axis !== 1 && Math.abs(s.p[1]! - s.rect.min[1]) < POS_EPS) return true;
  const planes = [`${across}|${mm(v)}`, `1|${mm(s.p[1]!)}`];
  return planes.some((k) => (byPlane.get(k) ?? []).some((r) => r !== s.rect && rectContains(r, s)));
};

/** G3: T-vertices, non-manifold edges, and open crack length within one chunk mesh. */
export const closure = (
  mesh: BlockMesh,
  bounds: readonly [number, number, number, number],
): ClosureReport => {
  const lines = indexLines(mesh);
  const edgeUse = new Map<string, number>();
  const segUse = new Map<string, Segment[]>();
  const byPlane = new Map<string, FaceRect[]>();
  const tVerts = new Set<string>();
  for (let t = 0; t < mesh.indices.length / 3; t += 1) {
    const rect = triangleRect(mesh, t);
    if (rect) {
      const k = `${rect.axis}|${mm(rect.plane)}`;
      const list = byPlane.get(k);
      if (list) list.push(rect);
      else byPlane.set(k, [rect]);
    }
    for (const edge of triEdges(mesh, t)) {
      const ka = weldKey(...(vec(mesh.positions, edge[0], 3) as [number, number, number]));
      const kb = weldKey(...(vec(mesh.positions, edge[1], 3) as [number, number, number]));
      const ek = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      edgeUse.set(ek, (edgeUse.get(ek) ?? 0) + 1);
      const axis = edgeAxis(mesh, edge);
      if (axis < 0 || !rect) continue;
      const { cuts, p } = splitEdge(mesh, edge, axis, lines, tVerts);
      if (axis === 1) continue;
      for (let i = 0; i + 1 < cuts.length; i += 1) {
        const seg = {
          key: `${lineKey(axis, p)}|${cuts[i]}`,
          axis,
          p,
          lo: cuts[i]!,
          hi: cuts[i + 1]!,
          rect,
        };
        const list = segUse.get(seg.key);
        if (list) list.push(seg);
        else segUse.set(seg.key, [seg]);
      }
    }
  }
  let openMm = 0;
  for (const segs of segUse.values()) {
    if (segs.length !== 1) continue;
    const s = segs[0]!;
    if (!isExcludedOpen(s, bounds, byPlane)) openMm += s.hi - s.lo;
  }
  let nonManifoldEdges = 0;
  for (const n of edgeUse.values()) if (n > 2) nonManifoldEdges += 1;
  return { tVertices: tVerts.size, nonManifoldEdges, openEdgeM: openMm / 1000 };
};
