import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import { srgbChannelToLinear } from '../../../textures/colorSpace';
import { emitTreeWoodQuads } from '../../tree/treeWoodMesh';
import type { StructureGrid, StructureLightingField } from '../contract';
import { tileMeanSrgb } from '../tiles/tileSemantics';
import { createBatchDraft, type BatchStore } from './batch';

const sampleGridSky = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
): number => {
  const [w, h, d] = grid.size;
  const gx = Math.max(0, Math.min(w - 1, Math.floor(x + w * 0.5)));
  const gy = Math.max(0, Math.min(h - 1, Math.floor(y - (grid.originY ?? 0))));
  const gz = Math.max(0, Math.min(d - 1, Math.floor(z + d * 0.5)));
  return 0.42 + 0.58 * (lighting.sky[(gy * d + gz) * w + gx]! / 255);
};

const resolveBarkLinearRgb = (
  catalog: SurfaceCatalog | undefined,
  barkSurface: string,
  cache: Map<string, readonly [number, number, number]>,
): readonly [number, number, number] => {
  const hit = cache.get(barkSurface);
  if (hit) return hit;
  const srgb = catalog ? tileMeanSrgb(barkSurface, catalog) : null;
  const rgb: readonly [number, number, number] = srgb
    ? [srgbChannelToLinear(srgb[0]), srgbChannelToLinear(srgb[1]), srgbChannelToLinear(srgb[2])]
    : [0.16, 0.11, 0.07];
  cache.set(barkSurface, rgb);
  return rgb;
};

/**
 * Emits tapered wood geometry from `grid.treeHierarchy` into a structure `BatchStore`.
 * For `horizon = false` (LOD0/LOD1), routes into per-bark opaque textured batches; for
 * `horizon = true` (LOD2), routes into the single untextured vertex-colored batch so
 * `lodEmit.ts` merges trunk + boughs + crown into one LOD2 draw call.
 */
export const emitStructureTreeWood = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  store: BatchStore,
  lod: 0 | 1 | 2,
  maxY: number,
  horizon: boolean,
  catalog?: SurfaceCatalog,
): number => {
  const hierarchy = grid.treeHierarchy;
  if (!hierarchy || hierarchy.limbs.length === 0) return 0;
  const originY = grid.originY ?? 0;
  const yShift = -originY;
  const clipMaxY = maxY + originY;
  const rgbCache = new Map<string, readonly [number, number, number]>();
  const horizonBatch = horizon
    ? store.getOrCreateRaw('opaque:', () => createBatchDraft('opaque', '', ''))
    : null;
  let quads = 0;
  emitTreeWoodQuads(
    hierarchy,
    { lod, unitSquareUv: true, maxY: clipMaxY, groundY: 0 },
    (limb, q) => {
      const batch = horizonBatch ?? store.get('opaque', limb.barkSurface);
      const base = batch.positions.length / 3;
      const midX = (q.p0[0] + q.p2[0]) * 0.5;
      const midY = (q.p0[1] + q.p2[1]) * 0.5;
      const midZ = (q.p0[2] + q.p2[2]) * 0.5;
      const sky = sampleGridSky(grid, lighting, midX, midY, midZ);
      const [br, bg, bb] = horizon
        ? resolveBarkLinearRgb(catalog, limb.barkSurface, rgbCache)
        : ([1, 1, 1] as const);
      const cBot = q.aoBottom * sky;
      const cTop = q.aoTop * sky;
      batch.positions.push3(q.p0[0], q.p0[1] + yShift, q.p0[2]);
      batch.positions.push3(q.p1[0], q.p1[1] + yShift, q.p1[2]);
      batch.positions.push3(q.p2[0], q.p2[1] + yShift, q.p2[2]);
      batch.positions.push3(q.p3[0], q.p3[1] + yShift, q.p3[2]);
      batch.normals.push3(q.n0[0], q.n0[1], q.n0[2]);
      batch.normals.push3(q.n1[0], q.n1[1], q.n1[2]);
      batch.normals.push3(q.n2[0], q.n2[1], q.n2[2]);
      batch.normals.push3(q.n3[0], q.n3[1], q.n3[2]);
      batch.uvs.push2(q.u0, q.v0);
      batch.uvs.push2(q.u1, q.v0);
      batch.uvs.push2(q.u1, q.v1);
      batch.uvs.push2(q.u0, q.v1);
      batch.colors.push3(br * cBot, bg * cBot, bb * cBot);
      batch.colors.push3(br * cBot, bg * cBot, bb * cBot);
      batch.colors.push3(br * cTop, bg * cTop, bb * cTop);
      batch.colors.push3(br * cTop, bg * cTop, bb * cTop);
      batch.indices.pushQuadIndices(base, false);
      quads += 1;
    },
  );
  return quads;
};
