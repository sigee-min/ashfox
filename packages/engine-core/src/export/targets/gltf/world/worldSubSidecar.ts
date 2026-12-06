import type { WorldProduct } from '../../../../compiler/world/contract';
import { computePointSkyAccess } from './worldSkyLight';
import { collectMergedCaveAndBasementIntervals } from './worldSubCuts';

interface SubterraneanSpanEntry {
  readonly cellIdx: number;
  readonly flags: number;
  readonly skyAccess: number;
  readonly floorY: number;
  readonly ceilingY: number;
}

const resolveCellSubFlags = (product: WorldProduct, wx: number, wz: number): number => {
  let flags = 1;
  for (const c of product.caves) {
    if (
      c.portals.some((p) => Math.hypot(wx - p.position[0], wz - p.position[2]) <= p.radius + 1.5)
    ) {
      flags |= 2;
    }
    if (
      c.connectRoads &&
      c.segments.some(
        (s) => !s.branchId && Math.hypot(wx - s.center[0], wz - s.center[2]) <= s.radius + 1,
      )
    ) {
      flags |= 4;
    }
  }
  return flags;
};

const appendCellSubSpans = (
  product: WorldProduct,
  cellIdx: number,
  wx: number,
  wz: number,
  spans: SubterraneanSpanEntry[],
): void => {
  const cuts = collectMergedCaveAndBasementIntervals(product, wx, wz, 1);
  if (cuts.length === 0) return;
  const flags = resolveCellSubFlags(product, wx, wz);
  for (const [floorY, ceilingY] of cuts) {
    if (ceilingY - floorY < 1.8) continue;
    spans.push({
      cellIdx,
      flags,
      skyAccess: computePointSkyAccess(product, wx, floorY + 0.5, wz, true),
      floorY,
      ceilingY,
    });
  }
};

const packSubBinBytes = (subRes: number, spans: readonly SubterraneanSpanEntry[]): Uint8Array => {
  const bytes = new Uint8Array(12 + spans.length * 12);
  const view = new DataView(bytes.buffer);
  bytes.set([65, 83, 85, 66], 0); // 'ASUB'
  view.setUint16(4, 1, true);
  view.setUint16(6, subRes, true);
  view.setUint32(8, spans.length, true);
  for (let i = 0; i < spans.length; i += 1) {
    const sp = spans[i]!;
    const off = 12 + i * 12;
    view.setUint16(off, sp.cellIdx, true);
    view.setUint8(off + 2, sp.flags);
    view.setUint8(off + 3, Math.round(sp.skyAccess * 255));
    view.setFloat32(off + 4, sp.floorY, true);
    view.setFloat32(off + 8, sp.ceilingY, true);
  }
  return bytes;
};

/**
 * Encodes sparse multi-layer subterranean span data (`chunks/c_<cx>_<cz>.sub.bin`) ONLY for
 * chunks containing caves or basements; chunks without subterranean spans return `null` (0 bytes).
 */
export const encodeChunkSubBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly subRes: number; readonly spanCount: number; readonly bytes: Uint8Array } | null => {
  const hasAnyBasement = product.settlements.some((s) =>
    s.placements.some((p) => (p.subterraneanVolumes?.length ?? 0) > 0),
  );
  if (product.caves.length === 0 && !hasAnyBasement) return null;
  const subRes = Math.min(64, Math.max(8, product.heightfield.chunkQuads));
  const step = product.heightfield.chunkSize / subRes;
  const spans: SubterraneanSpanEntry[] = [];
  for (let lz = 0; lz < subRes; lz += 1) {
    const wz = originZ + (lz + 0.5) * step;
    for (let lx = 0; lx < subRes; lx += 1) {
      appendCellSubSpans(product, lz * subRes + lx, originX + (lx + 0.5) * step, wz, spans);
    }
  }
  if (spans.length === 0) return null;
  return { subRes, spanCount: spans.length, bytes: packSubBinBytes(subRes, spans) };
};
