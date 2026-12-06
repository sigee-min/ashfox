import type {
  WorldCaveChamber,
  WorldCavePortal,
  WorldCompiledCave,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { atlasTileIndex } from './worldAtlas';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { computePointSkyAccess } from './worldSkyLight';
import { aoQuadUv1 } from './worldTerrainAo';

const TILE_CAVE = atlasTileIndex('cave_stone');
const TILE_TIMBER = atlasTileIndex('bridge_timber');
const TILE_ARCH = atlasTileIndex('bridge_arch');
const TILE_CONCRETE = atlasTileIndex('concrete_slab');
const TILE_BASALT = atlasTileIndex('dark_basalt');
const TILE_ASPHALT = atlasTileIndex('asphalt_road');

const inChunkRect = (wx: number, wz: number, ox: number, oz: number, spanM: number): boolean =>
  wx >= ox - 2 && wx < ox + spanM + 2 && wz >= oz - 2 && wz < oz + spanM + 2;

const pushBoxSides = (
  buf: TerrainMeshBuffers,
  cs: readonly (readonly [number, number])[],
  cy0: number,
  topY: number,
  uv: readonly number[],
  uv1: readonly [number, number, number, number, number, number, number, number],
  sky4: readonly number[],
): void => {
  for (let i = 0; i < 4; i += 1) {
    const a = cs[i]!;
    const b = cs[(i + 1) % 4]!;
    const el = Math.max(1e-4, Math.hypot(b[0] - a[0], b[1] - a[1]));
    pushTerrainQuad(
      buf,
      [a[0], cy0, a[1], b[0], cy0, b[1], b[0], topY, b[1], a[0], topY, a[1]],
      [-(b[1] - a[1]) / el, 0, (b[0] - a[0]) / el],
      uv,
      uv1,
      false,
      sky4,
    );
  }
};

const pushBox = (
  buf: TerrainMeshBuffers,
  cx: number,
  cy0: number,
  cz: number,
  dx: number,
  dz: number,
  halfW: number,
  halfL: number,
  topY: number,
  tileIdx: number,
  sky: number,
  ao = 0.85,
): void => {
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const [tx, tz] = [dx / len, dz / len];
  const [rx, rz] = [tz, -tx];
  const pt = (l: number, w: number): readonly [number, number] => [
    cx + tx * l + rx * w,
    cz + tz * l + rz * w,
  ];
  const [c0, c1, c2, c3] = [
    pt(-halfL, -halfW),
    pt(halfL, -halfW),
    pt(halfL, halfW),
    pt(-halfL, halfW),
  ];
  const uv = [0, 0, 0, 1, 1, 1, 1, 0];
  const uv1 = aoQuadUv1(ao, ao, ao, ao, tileIdx);
  const sky4 = [sky, sky, sky, sky];
  const top = [c0[0], topY, c0[1], c1[0], topY, c1[1], c2[0], topY, c2[1], c3[0], topY, c3[1]];
  const bot = [c0[0], cy0, c0[1], c3[0], cy0, c3[1], c2[0], cy0, c2[1], c1[0], cy0, c1[1]];
  pushTerrainQuad(buf, top, [0, 1, 0], uv, uv1, false, sky4);
  pushTerrainQuad(buf, bot, [0, -1, 0], uv, uv1, false, sky4);
  pushBoxSides(buf, [c0, c1, c2, c3], cy0, topY, uv, uv1, sky4);
};

const emitPortalCollar = (
  cave: WorldCompiledCave,
  portal: WorldCavePortal,
  buf: TerrainMeshBuffers,
): void => {
  const [px, py, pz] = portal.position;
  const [dx, dz] = portal.outwardDir;
  const [rx, rz] = [dz, -dx];
  const tile =
    cave.profile === 'timbered_mine'
      ? TILE_TIMBER
      : cave.profile === 'masonry_vault'
        ? TILE_ARCH
        : cave.profile === 'bored_tunnel'
          ? TILE_CONCRETE
          : TILE_CAVE;
  const spanW = portal.radius + 0.4;
  const pierW = 0.65;
  const pierD = 0.9;
  const topY = py + portal.height;
  for (const sgn of [-1, 1]) {
    pushBox(
      buf,
      px + rx * sgn * spanW,
      py,
      pz + rz * sgn * spanW,
      dx,
      dz,
      pierW,
      pierD,
      topY,
      tile,
      0.95,
      0.88,
    );
  }
  pushBox(buf, px, topY - 0.1, pz, dx, dz, spanW + pierW, pierD, topY + 0.85, tile, 0.95, 0.92);
};

const emitKarstDressing = (
  product: WorldProduct,
  cave: WorldCompiledCave,
  idx: number,
  buf: TerrainMeshBuffers,
): void => {
  const seg = cave.segments[idx]!;
  const [cx, fy, cz] = seg.center;
  const sky = computePointSkyAccess(product, cx, fy + 1.5, cz, true);
  const off = (idx % 2 === 0 ? 1 : -1) * Math.max(0.6, seg.radius * 0.68);
  const next = cave.segments[Math.min(cave.segments.length - 1, idx + 1)]!.center;
  const [dx, dz] = [next[0] - cx, next[2] - cz];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const [rx, rz] = [dz / len, -dx / len];
  pushBox(
    buf,
    cx + rx * off,
    seg.ceilingY - 1.15,
    cz + rz * off,
    dx,
    dz,
    0.24,
    0.24,
    seg.ceilingY + 0.05,
    TILE_CAVE,
    sky,
    0.72,
  );
  if (idx % 12 === 0) {
    pushBox(
      buf,
      cx - rx * off,
      fy,
      cz - rz * off,
      dx,
      dz,
      0.28,
      0.28,
      fy + 1.1,
      TILE_BASALT,
      sky,
      0.78,
    );
  }
};

const emitTimberMineDressing = (
  product: WorldProduct,
  cave: WorldCompiledCave,
  idx: number,
  buf: TerrainMeshBuffers,
): void => {
  const seg = cave.segments[idx]!;
  const [cx, fy, cz] = seg.center;
  const sky = computePointSkyAccess(product, cx, fy + 1.5, cz, true);
  const next = cave.segments[Math.min(cave.segments.length - 1, idx + 1)]!.center;
  const [dx, dz] = [next[0] - cx, next[2] - cz];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const [rx, rz] = [dz / len, -dx / len];
  const halfSpan = Math.max(0.9, seg.radius - 0.35);
  for (const sgn of [-1, 1]) {
    pushBox(
      buf,
      cx + rx * sgn * halfSpan,
      fy,
      cz + rz * sgn * halfSpan,
      dx,
      dz,
      0.2,
      0.2,
      seg.ceilingY,
      TILE_TIMBER,
      sky,
      0.76,
    );
  }
  pushBox(
    buf,
    cx,
    seg.ceilingY - 0.38,
    cz,
    dx,
    dz,
    halfSpan + 0.2,
    0.22,
    seg.ceilingY,
    TILE_TIMBER,
    sky,
    0.78,
  );
  pushBox(buf, cx, fy, cz, dx, dz, 0.95, 0.22, fy + 0.14, TILE_TIMBER, sky, 0.8);
};

const emitMasonryDressing = (
  product: WorldProduct,
  cave: WorldCompiledCave,
  idx: number,
  buf: TerrainMeshBuffers,
): void => {
  const seg = cave.segments[idx]!;
  const [cx, fy, cz] = seg.center;
  const sky = computePointSkyAccess(product, cx, fy + 1.5, cz, true);
  const next = cave.segments[Math.min(cave.segments.length - 1, idx + 1)]!.center;
  const [dx, dz] = [next[0] - cx, next[2] - cz];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const [rx, rz] = [dz / len, -dx / len];
  const halfSpan = Math.max(0.9, seg.radius - 0.3);
  for (const sgn of [-1, 1]) {
    pushBox(
      buf,
      cx + rx * sgn * halfSpan,
      fy,
      cz + rz * sgn * halfSpan,
      dx,
      dz,
      0.26,
      0.3,
      seg.ceilingY,
      TILE_ARCH,
      sky,
      0.8,
    );
  }
  pushBox(
    buf,
    cx,
    seg.ceilingY - 0.35,
    cz,
    dx,
    dz,
    halfSpan + 0.25,
    0.28,
    seg.ceilingY,
    TILE_ARCH,
    sky,
    0.78,
  );
};

const emitBoredTunnelDressing = (
  product: WorldProduct,
  cave: WorldCompiledCave,
  idx: number,
  buf: TerrainMeshBuffers,
): void => {
  const seg = cave.segments[idx]!;
  const [cx, fy, cz] = seg.center;
  const sky = computePointSkyAccess(product, cx, fy + 1.5, cz, true);
  const next = cave.segments[Math.min(cave.segments.length - 1, idx + 1)]!.center;
  const [dx, dz] = [next[0] - cx, next[2] - cz];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const [rx, rz] = [dz / len, -dx / len];
  const halfSpan = Math.max(1.0, seg.radius - 0.28);
  for (const sgn of [-1, 1]) {
    pushBox(
      buf,
      cx + rx * sgn * halfSpan,
      fy,
      cz + rz * sgn * halfSpan,
      dx,
      dz,
      0.42,
      0.45,
      fy + 0.28,
      TILE_CONCRETE,
      sky,
      0.84,
    );
  }
  pushBox(
    buf,
    cx,
    seg.ceilingY - 0.26,
    cz,
    dx,
    dz,
    0.32,
    0.7,
    seg.ceilingY,
    TILE_ASPHALT,
    sky,
    0.92,
  );
};

const PILLAR_TILE_BY_KIND: Record<Exclude<WorldCaveChamber['pillars'], 'none'>, number> = {
  natural: TILE_CAVE,
  timber: TILE_TIMBER,
  masonry: TILE_ARCH,
  concrete: TILE_CONCRETE,
};

const emitChamberPillarCorner = (
  product: WorldProduct,
  ch: WorldCaveChamber,
  tile: number,
  px: number,
  pz: number,
  buf: TerrainMeshBuffers,
): void => {
  if (ch.skylight > 0 && Math.hypot(px - ch.center[0], pz - ch.center[2]) <= ch.skylight + 1.0) {
    return;
  }
  const sky = computePointSkyAccess(product, px, ch.center[1] + ch.height * 0.5, pz, true);
  pushBox(buf, px, ch.center[1], pz, 1, 0, 0.52, 0.52, ch.center[1] + ch.height, tile, sky, 0.8);
};

const emitChamberPillars = (
  product: WorldProduct,
  ch: WorldCaveChamber,
  buf: TerrainMeshBuffers,
  ox: number,
  oz: number,
  spanM: number,
): void => {
  if (ch.pillars === 'none' || ch.rx < 5 || ch.rz < 5) return;
  const tile = PILLAR_TILE_BY_KIND[ch.pillars];
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const px = ch.center[0] + sx * ch.rx * 0.44;
      const pz = ch.center[2] + sz * ch.rz * 0.44;
      if (inChunkRect(px, pz, ox, oz, spanM)) {
        emitChamberPillarCorner(product, ch, tile, px, pz, buf);
      }
    }
  }
};

type SegmentDresser = (
  product: WorldProduct,
  cave: WorldCompiledCave,
  idx: number,
  buf: TerrainMeshBuffers,
) => void;

const PROFILE_DRESSERS: Record<WorldCompiledCave['profile'], SegmentDresser> = {
  karst_cavern: emitKarstDressing,
  timbered_mine: emitTimberMineDressing,
  masonry_vault: emitMasonryDressing,
  bored_tunnel: emitBoredTunnelDressing,
};

/** Emits profile-matched 3D portal collars, chamber pillars, and deterministic subterranean dressing. */
export const emitSubterraneanProfileProps = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  buf: TerrainMeshBuffers,
): void => {
  for (const cave of product.caves) {
    for (const portal of cave.portals) {
      if (inChunkRect(portal.position[0], portal.position[2], originX, originZ, spanM)) {
        emitPortalCollar(cave, portal, buf);
      }
    }
    for (const ch of cave.chambers) emitChamberPillars(product, ch, buf, originX, originZ, spanM);
    const dress = PROFILE_DRESSERS[cave.profile];
    for (let i = 2; i < cave.segments.length - 1; i += 6) {
      const seg = cave.segments[i]!;
      if (inChunkRect(seg.center[0], seg.center[2], originX, originZ, spanM)) {
        dress(product, cave, i, buf);
      }
    }
  }
};
