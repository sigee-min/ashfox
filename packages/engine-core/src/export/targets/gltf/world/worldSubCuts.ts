import { clamp, clamp01 } from '@ashfox/internal-contracts';
import type {
  WorldCaveChamber,
  WorldCaveSegment,
  WorldCompiledCave,
  WorldProduct,
} from '../../../../compiler/world/contract';
import type { WorldCaveProfile, WorldRoadSurface } from '../../../../project/world/contract';
import { atlasTileIndex } from './worldAtlas';
import { subterraneanIndex, type IndexedBasement } from './worldSubIndex';

export type SolidInterval = readonly [number, number];

interface VaultCutSample {
  readonly floorY: number;
  readonly ceilingY: number;
  readonly floorLayer: number;
  readonly ceilLayer: number;
  readonly isPortal: boolean;
}

const TILE_CAVE = atlasTileIndex('cave_stone');
const TILE_TIMBER = atlasTileIndex('bridge_timber');
const TILE_ARCH = atlasTileIndex('bridge_arch');
const TILE_COBBLE = atlasTileIndex('cobble_road');
const TILE_ASPHALT = atlasTileIndex('asphalt_road');
const TILE_CONCRETE = atlasTileIndex('concrete_slab');
const TILE_GRAVEL = atlasTileIndex('riverbed_pebble');
const TILE_DIRT = atlasTileIndex('dirt_path');
const FLOOR_STEP_M = 0.25;

const SURFACE_TILE: Readonly<Record<WorldRoadSurface, number>> = {
  cobble: TILE_COBBLE,
  stone: TILE_ARCH,
  asphalt: TILE_ASPHALT,
  concrete: TILE_CONCRETE,
  gravel: TILE_GRAVEL,
  dirt: TILE_DIRT,
  sand: TILE_DIRT,
};

const PROFILE_TILES: Readonly<Record<WorldCaveProfile, readonly [number, number]>> = {
  karst_cavern: [TILE_CAVE, TILE_CAVE],
  timbered_mine: [TILE_DIRT, TILE_TIMBER],
  masonry_vault: [TILE_COBBLE, TILE_ARCH],
  bored_tunnel: [TILE_CONCRETE, TILE_CONCRETE],
};

const snapStep = (v: number): number => Math.round(v / FLOOR_STEP_M) * FLOOR_STEP_M;

const segDistSq2d = (
  wx: number,
  wz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const [abx, abz] = [bx - ax, bz - az];
  const lenSq = abx * abx + abz * abz;
  const t = lenSq > 1e-6 ? clamp(((wx - ax) * abx + (wz - az) * abz) / lenSq, 0, 1) : 0;
  return (wx - (ax + abx * t)) ** 2 + (wz - (az + abz * t)) ** 2;
};

const vaultProfileHeights = (
  profile: WorldCaveProfile,
  wx: number,
  wz: number,
  baseFloor: number,
  baseCeil: number,
  normD: number,
): readonly [number, number] => {
  const rawH = Math.max(2.6, baseCeil - baseFloor);
  if (profile === 'karst_cavern') {
    const bank = normD > 0.85 ? 0.35 * ((normD - 0.85) / 0.15) ** 2 : 0;
    const relief = Math.sin(wx * 0.65) * Math.cos(wz * 0.72) * 0.3;
    const ceil = Math.max(baseFloor + bank + 2.55, baseCeil - rawH * 0.42 * normD * normD + relief);
    return [snapStep(baseFloor + bank), snapStep(ceil)];
  }
  if (profile === 'timbered_mine') {
    const haunch = normD > 0.75 ? rawH * 0.28 * ((normD - 0.75) / 0.25) : 0;
    return [snapStep(baseFloor), snapStep(Math.max(baseFloor + 2.55, baseCeil - haunch))];
  }
  const springRatio = profile === 'masonry_vault' ? 0.48 : 0.35;
  const arch = Math.sqrt(Math.max(0, 1 - normD * normD));
  const ceil = Math.max(
    baseFloor + 2.55,
    baseFloor + rawH * (springRatio + (1 - springRatio) * arch),
  );
  return [snapStep(baseFloor), snapStep(ceil)];
};

const isInChamberPillar = (ch: WorldCaveChamber, wx: number, wz: number): boolean => {
  if (ch.pillars === 'none' || ch.rx < 5 || ch.rz < 5) return false;
  const pxOff = ch.rx * 0.44;
  const pzOff = ch.rz * 0.44;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const px = ch.center[0] + sx * pxOff;
      const pz = ch.center[2] + sz * pzOff;
      if (ch.skylight > 0 && Math.hypot(px - ch.center[0], pz - ch.center[2]) <= ch.skylight + 1.0)
        continue;
      if (Math.hypot(wx - px, wz - pz) <= 0.85) return true;
    }
  }
  return false;
};

const sampleSegmentCutAt = (
  cave: WorldCompiledCave,
  a: WorldCaveSegment,
  b: WorldCaveSegment,
  wx: number,
  wz: number,
  portalBoost: number,
): VaultCutSample | null => {
  const r = Math.max(0.5, Math.max(a.radius, b.radius) - 0.05 + portalBoost);
  const dSq = segDistSq2d(wx, wz, a.center[0], a.center[2], b.center[0], b.center[2]);
  if (dSq > r * r) return null;
  const normD = clamp01(Math.sqrt(dSq) / r);
  const [floorY, ceilingY] = vaultProfileHeights(
    cave.profile,
    wx,
    wz,
    Math.min(a.floorY, b.floorY),
    Math.max(a.ceilingY, b.ceilingY),
    normD,
  );
  const [defFloor, defCeil] = PROFILE_TILES[cave.profile];
  const floorLayer = b.roadSurface ? SURFACE_TILE[b.roadSurface] : defFloor;
  return { floorY, ceilingY, floorLayer, ceilLayer: defCeil, isPortal: portalBoost > 0 };
};

const sampleChamberCutAt = (
  cave: WorldCompiledCave,
  ch: WorldCaveChamber,
  wx: number,
  wz: number,
): VaultCutSample | null => {
  const rho = Math.hypot((wx - ch.center[0]) / ch.rx, (wz - ch.center[2]) / ch.rz);
  if (rho > 1.0 || isInChamberPillar(ch, wx, wz)) return null;
  const inSkylight =
    ch.skylight > 0 && Math.hypot(wx - ch.center[0], wz - ch.center[2]) <= ch.skylight;
  const ceilY = inSkylight
    ? ch.center[1] + ch.height + 64
    : snapStep(ch.center[1] + Math.max(2.6, ch.height * (1 - 0.36 * rho * rho)));
  const [defFloor, defCeil] = PROFILE_TILES[cave.profile];
  return {
    floorY: snapStep(ch.center[1]),
    ceilingY: ceilY,
    floorLayer: defFloor,
    ceilLayer: defCeil,
    isPortal: inSkylight,
  };
};

const sampleBasementCut = (
  { volume, cos, sin }: IndexedBasement,
  wx: number,
  wz: number,
): [number, number] | null => {
  const [dx, dz] = [wx - volume.center[0], wz - volume.center[1]];
  const [lx, lz] = [cos * dx - sin * dz, sin * dx + cos * dz];
  return Math.abs(lx) <= volume.halfExtents[0] - 0.45 &&
    Math.abs(lz) <= volume.halfExtents[1] - 0.45
    ? [volume.minY, volume.maxY]
    : null;
};

type SubterraneanIndex = ReturnType<typeof subterraneanIndex>;
type IndexedCut = ReturnType<SubterraneanIndex['cutsNear']>[number]['value'];
type BoostedCaves = ReturnType<SubterraneanIndex['boostedCaves']>;

const sampleVaultCut = (
  value: Exclude<IndexedCut, IndexedBasement>,
  wx: number,
  wz: number,
  boost: number,
  getBoostedCaves: () => BoostedCaves,
): VaultCutSample | null => {
  if (value.kind === 'chamber') {
    return sampleChamberCutAt(value.cave, value.chamber, wx, wz);
  }
  const portalBoost = boost > 0 && getBoostedCaves().has(value.cave) ? boost : 0;
  return sampleSegmentCutAt(value.cave, value.a, value.b, wx, wz, portalBoost);
};

export const visitCutsAtPoint = (
  product: WorldProduct,
  wx: number,
  wz: number,
  stepM: number,
  addVault: (cut: VaultCutSample, owner: Exclude<IndexedCut, IndexedBasement>) => void,
  addBasement?: (interval: [number, number]) => void,
): void => {
  const index = subterraneanIndex(product);
  const boost = stepM > 1 ? stepM * 0.35 : 0;
  let boostedCaves: BoostedCaves | undefined;
  const getBoostedCaves = (): BoostedCaves =>
    (boostedCaves ??= index.boostedCaves(wx, wz, stepM * 0.65));
  for (const { value } of index.cutsNear(wx, wz, boost)) {
    if (value.kind === 'basement') {
      const cut = addBasement && sampleBasementCut(value, wx, wz);
      if (cut) addBasement(cut);
      continue;
    }
    const cut = sampleVaultCut(value, wx, wz, boost, getBoostedCaves);
    if (cut) addVault(cut, value);
  }
};

/** Collects raw cave/chamber vault cuts intersecting `(wx, wz)`. */
export const collectVaultCutsAtPoint = (
  product: WorldProduct,
  wx: number,
  wz: number,
  stepM = 1,
): readonly VaultCutSample[] => {
  const out: VaultCutSample[] = [];
  visitCutsAtPoint(product, wx, wz, stepM, (cut) => out.push(cut));
  return out;
};

/** Merges raw `[floorY, ceilingY]` cave + basement intervals at `(wx, wz)`. */
export const collectMergedCaveAndBasementIntervals = (
  product: WorldProduct,
  wx: number,
  wz: number,
  stepM = 1,
): readonly SolidInterval[] => {
  const raw: [number, number][] = [];
  visitCutsAtPoint(
    product,
    wx,
    wz,
    stepM,
    ({ floorY, ceilingY }) => raw.push([floorY, ceilingY]),
    (interval) => raw.push(interval),
  );
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [raw[0]!];
  for (let i = 1; i < raw.length; i += 1) {
    const cur = raw[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else merged.push(cur);
  }
  return merged;
};
