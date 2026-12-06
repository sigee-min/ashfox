import type {
  WorldCompiledFarmPlot,
  WorldCompiledLane,
  WorldCompiledQuay,
  WorldCompiledRetainingWall,
  WorldCompiledSettlement,
  WorldCompiledStaircase,
} from '../../../../compiler/world/contract';
import { atlasTileUvRect } from './worldAtlas';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { aoQuadUv1 } from './worldTerrainAo';

const inChunkRect = (
  mx: number,
  mz: number,
  originX: number,
  originZ: number,
  spanM: number,
): boolean => mx >= originX && mx < originX + spanM && mz >= originZ && mz < originZ + spanM;

/** Emits an outward-wound oriented box into chunk terrain mesh buffers. */
export const emitOrientedBoxQuads = (
  buf: TerrainMeshBuffers,
  cx: number,
  cz: number,
  dx: number,
  dz: number,
  halfW: number,
  halfLen: number,
  botY: number,
  topY: number,
  rect: readonly [number, number, number, number],
): void => {
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const [tx, tz] = [dx / len, dz / len];
  const [rx, rz] = [tz, -tx];
  const p = (l: number, w: number): readonly [number, number] => [
    cx + tx * l + rx * w,
    cz + tz * l + rz * w,
  ];
  const [c0, c1, c2, c3] = [
    p(-halfLen, -halfW),
    p(halfLen, -halfW),
    p(halfLen, halfW),
    p(-halfLen, halfW),
  ];
  const [u0, v0, u1, v1] = rect;
  const uv = [u0, v1, u0, v0, u1, v0, u1, v1];
  const uv1Top = aoQuadUv1(0.95, 0.95, 0.95, 0.95);
  pushTerrainQuad(
    buf,
    [c0[0], topY, c0[1], c1[0], topY, c1[1], c2[0], topY, c2[1], c3[0], topY, c3[1]],
    [0, 1, 0],
    uv,
    uv1Top,
  );
  const corners = [c0, c1, c2, c3] as const;
  const uv1Side = aoQuadUv1(0.7, 0.92, 0.92, 0.7);
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i]!;
    const b = corners[(i + 1) % 4]!;
    const ex = b[0] - a[0];
    const ez = b[1] - a[1];
    const elen = Math.max(1e-4, Math.hypot(ex, ez));
    pushTerrainQuad(
      buf,
      [a[0], botY, a[1], b[0], botY, b[1], b[0], topY, b[1], a[0], topY, a[1]],
      [-ez / elen, 0, ex / elen],
      uv,
      uv1Side,
    );
  }
};

const emitRetainingWall = (
  w: WorldCompiledRetainingWall,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const dx = w.end[0] - w.start[0];
  const dz = w.end[1] - w.start[1];
  const len = Math.hypot(dx, dz);
  if (len < 0.5) return;
  const segs = Math.max(1, Math.ceil(len / 2.0));
  const segLen = len / segs;
  const rect = atlasTileUvRect(w.style === 'quay' ? 'bridge_arch' : 'alpine_cliff');
  for (let i = 0; i < segs; i += 1) {
    const t = (i + 0.5) / segs;
    const mx = w.start[0] + dx * t;
    const mz = w.start[1] + dz * t;
    if (!inChunkRect(mx, mz, originX, originZ, spanM)) continue;
    emitOrientedBoxQuads(
      buf,
      mx,
      mz,
      dx,
      dz,
      w.thickness * 0.5,
      segLen * 0.52,
      w.bottomY,
      w.topY,
      rect,
    );
  }
};

const emitStaircase = (
  st: WorldCompiledStaircase,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const dx = st.end[0] - st.start[0];
  const dz = st.end[2] - st.start[2];
  const len = Math.hypot(dx, dz);
  if (len < 1) return;
  const count = Math.max(2, st.stepCount);
  const stepRun = len / count;
  const stepRect = atlasTileUvRect('cobble_road');
  const curbRect = atlasTileUvRect('bridge_arch');
  const [tx, tz] = [dx / len, dz / len];
  const [rx, rz] = [tz, -tx];
  const halfW = st.width * 0.5;
  for (let i = 0; i < count; i += 1) {
    const t = (i + 0.5) / count;
    const mx = st.start[0] + dx * t;
    const mz = st.start[2] + dz * t;
    if (!inChunkRect(mx, mz, originX, originZ, spanM)) continue;
    const y = st.start[1] + (st.end[1] - st.start[1]) * t;
    emitOrientedBoxQuads(
      buf,
      mx,
      mz,
      dx,
      dz,
      halfW - 0.25,
      stepRun * 0.55,
      y - 0.8,
      y + 0.15,
      stepRect,
    );
    for (const side of [-1, 1] as const) {
      const cx = mx + rx * side * (halfW - 0.12);
      const cz = mz + rz * side * (halfW - 0.12);
      emitOrientedBoxQuads(buf, cx, cz, dx, dz, 0.16, stepRun * 0.55, y - 0.6, y + 0.42, curbRect);
    }
  }
};

const emitQuayPier = (
  q: WorldCompiledQuay,
  mx: number,
  mz: number,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  if (!q.pierDir || !q.pierLength) return;
  const [px, pz] = q.pierDir;
  const deckX = mx + px * (q.pierLength * 0.5);
  const deckZ = mz + pz * (q.pierLength * 0.5);
  if (!inChunkRect(deckX, deckZ, originX, originZ, spanM)) return;
  emitOrientedBoxQuads(
    buf,
    deckX,
    deckZ,
    px,
    pz,
    1.4,
    q.pierLength * 0.5,
    q.topY - 0.35,
    q.topY + 0.15,
    atlasTileUvRect('bridge_timber'),
  );
  for (const frac of [0.25, 0.65, 0.95]) {
    for (const side of [-1.1, 1.1]) {
      emitOrientedBoxQuads(
        buf,
        mx + px * (q.pierLength * frac) + pz * side,
        mz + pz * (q.pierLength * frac) - px * side,
        px,
        pz,
        0.22,
        0.22,
        q.bottomY,
        q.topY + 0.85,
        atlasTileUvRect('bridge_timber'),
      );
    }
  }
};

const emitQuay = (
  q: WorldCompiledQuay,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const [dx, dz] = [q.end[0] - q.start[0], q.end[1] - q.start[1]];
  const [mx, mz] = [(q.start[0] + q.end[0]) * 0.5, (q.start[1] + q.end[1]) * 0.5];
  const len = Math.hypot(dx, dz);
  if (len >= 0.5 && inChunkRect(mx, mz, originX, originZ, spanM)) {
    emitOrientedBoxQuads(
      buf,
      mx,
      mz,
      dx,
      dz,
      1.4,
      len * 0.5,
      q.bottomY,
      q.topY,
      atlasTileUvRect('bridge_arch'),
    );
  }
  emitQuayPier(q, mx, mz, buf, originX, originZ, spanM);
};

const emitFarmPlot = (
  f: WorldCompiledFarmPlot,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  if (!inChunkRect(f.center[0], f.center[1], originX, originZ, spanM)) return;
  const rad = (f.facingDeg * Math.PI) / 180;
  const [dx, dz] = [Math.sin(rad), Math.cos(rad)];
  const [rx, rz] = [dz, -dx];
  const rows = Math.max(4, Math.min(9, Math.floor(f.size[0] / 1.5)));
  const rowW = Math.min(0.85, f.size[0] / (rows * 1.8));
  const ridgeTile =
    f.cropKind === 'grain' ? 'terracotta' : f.cropKind === 'orchard' ? 'grass_top' : 'moss';
  const soilRect = atlasTileUvRect('dirt');
  const cropRect = atlasTileUvRect(ridgeTile);
  const cropTop = f.cropKind === 'orchard' ? f.elevation + 0.85 : f.elevation + 0.65;
  for (let r = 0; r < rows; r += 1) {
    const off = (r - (rows - 1) * 0.5) * (f.size[0] / rows);
    const sx = f.center[0] + rx * off;
    const sz = f.center[1] + rz * off;
    emitOrientedBoxQuads(
      buf,
      sx,
      sz,
      dx,
      dz,
      rowW * 0.85,
      f.size[1] * 0.45,
      f.elevation - 0.1,
      f.elevation + 0.25,
      soilRect,
    );
    emitOrientedBoxQuads(
      buf,
      sx,
      sz,
      dx,
      dz,
      rowW * 0.52,
      f.size[1] * 0.43,
      f.elevation + 0.22,
      cropTop,
      cropRect,
    );
  }
};

const emitCurbedSidewalk = (
  lane: WorldCompiledLane,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  const curbH = lane.curbHeightM ?? 0;
  if (curbH <= 0 || lane.points.length < 2) return;
  const curbRect = atlasTileUvRect('concrete_slab');
  const sideOffset = lane.width * 0.5 + 0.18;
  for (let i = 1; i < lane.points.length; i += 1) {
    const a = lane.points[i - 1]!;
    const b = lane.points[i]!;
    const [dx, dz] = [b[0] - a[0], b[2] - a[2]];
    const len = Math.hypot(dx, dz);
    if (len < 0.25) continue;
    const [mx, mz] = [(a[0] + b[0]) * 0.5, (a[2] + b[2]) * 0.5];
    if (!inChunkRect(mx, mz, originX, originZ, spanM)) continue;
    const [rx, rz] = [-dz / len, dx / len];
    const baseY = Math.min(a[1], b[1]);
    for (const sign of [-1, 1] as const) {
      emitOrientedBoxQuads(
        buf,
        mx + rx * sideOffset * sign,
        mz + rz * sideOffset * sign,
        dx,
        dz,
        0.18,
        len * 0.5,
        baseY - 0.08,
        Math.max(a[1], b[1]) + curbH,
        curbRect,
      );
    }
  }
};

const emitVillageInfra = (
  v: NonNullable<WorldCompiledSettlement['village']>,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  for (const w of v.retainingWalls ?? []) emitRetainingWall(w, buf, originX, originZ, spanM);
  for (const st of v.staircases ?? []) emitStaircase(st, buf, originX, originZ, spanM);
  for (const lane of v.lanes) emitCurbedSidewalk(lane, buf, originX, originZ, spanM);
  for (const q of v.quays ?? []) emitQuay(q, buf, originX, originZ, spanM);
  for (const f of v.farmPlots ?? []) emitFarmPlot(f, buf, originX, originZ, spanM);
};

/** Emits chunk-static masonry retaining walls, stone staircases, harbor quays/piers, curbs, and farm plots. */
export const emitSettlementInfraGeometry = (
  settlements: readonly WorldCompiledSettlement[],
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
): void => {
  for (const s of settlements) {
    if (s.village) emitVillageInfra(s.village, buf, originX, originZ, spanM);
  }
};
