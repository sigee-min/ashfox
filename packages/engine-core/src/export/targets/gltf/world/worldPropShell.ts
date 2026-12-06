import { toLinear, type SrgbRgb } from '../../../../textures/colorSpace';
import type { FloraCellId } from './worldFloraTex';
import {
  DIRS_4,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  voxelKey,
  type BotanicalCard,
  type VoxelGrid,
} from './worldPropGrid';

type ShellPitchMode = 'broadleaf' | 'birch' | 'conifer' | 'palm' | 'shrub';

export interface BotanicalShellSpec {
  readonly cell: FloraCellId;
  readonly apexCell?: FloraCellId;
  readonly innerTone: SrgbRgb;
  readonly outerTone: SrgbRgb;
  readonly lod0Pairs: number;
  readonly apexPairs?: number;
  readonly spanRange: readonly [number, number];
  readonly halfWidthRange: readonly [number, number];
  readonly pitchMode: ShellPitchMode;
}

const ROOT_EMBED_M = 0.22;
const CROSS_ROLL_RAD = (32 * Math.PI) / 180;
const DEG = Math.PI / 180;

interface AnchorCandidate {
  readonly wx: number;
  readonly wy: number;
  readonly wz: number;
  readonly nx: number;
  readonly nz: number;
  readonly radial: number;
  readonly hFrac: number;
  readonly azim: number;
}

const crownStats = (leafGrid: VoxelGrid) => {
  let [sumX, sumZ, minY, maxY, count] = [0, 0, Infinity, -Infinity, 0];
  for (const key of leafGrid.cells.keys()) {
    const [x, y, z] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    sumX += x * leafGrid.size;
    sumZ += z * leafGrid.size;
    minY = Math.min(minY, y * leafGrid.size);
    maxY = Math.max(maxY, (y + 1) * leafGrid.size);
    count += 1;
  }
  const n = Math.max(1, count);
  return { cxM: sumX / n, czM: sumZ / n, minY, maxY };
};

const collectPerimeterCandidates = (leafGrid: VoxelGrid): AnchorCandidate[] => {
  const { cxM, czM, minY, maxY } = crownStats(leafGrid);
  const spanY = Math.max(0.5, maxY - minY);
  const out: AnchorCandidate[] = [];
  for (const key of leafGrid.cells.keys()) {
    const [x, y, z] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    let emptyHoriz = 0;
    for (const [dx, dz] of DIRS_4) {
      if (!leafGrid.cells.has(voxelKey(x + dx, y, z + dz))) emptyHoriz += 1;
    }
    if (emptyHoriz === 0) continue;
    const [wx, wy, wz] = [x * leafGrid.size, (y + 0.5) * leafGrid.size, z * leafGrid.size];
    const [dx, dz] = [wx - cxM, wz - czM];
    const radial = Math.hypot(dx, dz) || 0.25;
    out.push({
      wx,
      wy,
      wz,
      nx: dx / radial,
      nz: dz / radial,
      radial,
      hFrac: (wy - minY) / spanY,
      azim: Math.atan2(dz, dx),
    });
  }
  return out;
};

const selectStratifiedAnchors = (
  candidates: readonly AnchorCandidate[],
  targetPairs: number,
): AnchorCandidate[] => {
  if (candidates.length === 0 || targetPairs <= 0) return [];
  const tiers = Math.max(2, Math.min(6, Math.round(targetPairs / 3)));
  const sorted = [...candidates].sort((a, b) => {
    const ta = Math.min(tiers - 1, Math.floor(a.hFrac * tiers));
    const tb = Math.min(tiers - 1, Math.floor(b.hFrac * tiers));
    return ta - tb || a.azim - b.azim || b.radial - a.radial;
  });
  const selected: AnchorCandidate[] = [];
  const used = new Set<number>();
  const step = sorted.length / targetPairs;
  for (let i = 0; i < targetPairs; i += 1) {
    const idx = Math.min(sorted.length - 1, Math.floor(i * step));
    if (!used.has(idx)) {
      used.add(idx);
      selected.push(sorted[idx]!);
    }
  }
  for (let i = 0; i < sorted.length && selected.length < targetPairs; i += 1) {
    if (!used.has(i)) selected.push(sorted[i]!);
  }
  return selected;
};

const pitchAngleRad = (mode: ShellPitchMode, hFrac: number, rng: () => number): number => {
  const r = rng();
  if (mode === 'conifer') return (-24 - r * 12) * DEG;
  if (mode === 'palm') return (-16 - r * 16) * DEG;
  if (mode === 'birch') return hFrac > 0.72 ? (10 + r * 14) * DEG : (-10 - r * 16) * DEG;
  if (mode === 'shrub') return hFrac > 0.65 ? (18 + r * 22) * DEG : (-4 + r * 16) * DEG;
  if (hFrac > 0.72) return (18 + r * 22) * DEG;
  if (hFrac < 0.28) return (-8 - r * 12) * DEG;
  return (4 + r * 16) * DEG;
};

const pushCrossedPair = (
  cards: BotanicalCard[],
  cell: FloraCellId,
  origin: readonly [number, number, number],
  tip: readonly [number, number, number],
  halfWidth: number,
  rollJitter: number,
  innerTone: SrgbRgb,
  outerTone: SrgbRgb,
  swayWeight: number,
): void => {
  const innerTint = toLinear(innerTone);
  const outerTint = toLinear(outerTone);
  for (const sign of [1, -1] as const) {
    cards.push({
      cell,
      origin,
      tip,
      halfWidth,
      rollRad: sign * CROSS_ROLL_RAD + rollJitter,
      innerTint,
      outerTint,
      swayWeight,
    });
  }
};

const appendApexCrownCards = (
  cards: BotanicalCard[],
  leafGrid: VoxelGrid,
  spec: BotanicalShellSpec,
  pairCount: number,
  rng: () => number,
): void => {
  if (!spec.apexCell || pairCount <= 0) return;
  const { cxM, czM, maxY } = crownStats(leafGrid);
  const baseY = maxY - ROOT_EMBED_M;
  for (let i = 0; i < pairCount; i += 1) {
    const a = (i / Math.max(1, pairCount)) * Math.PI + rng() * 0.4;
    const lean = 0.08 + rng() * 0.06;
    const span = 0.96 + rng() * 0.2;
    const origin: readonly [number, number, number] = [cxM, baseY - i * 0.12, czM];
    const tip: readonly [number, number, number] = [
      cxM + Math.cos(a) * lean,
      baseY - i * 0.12 + span,
      czM + Math.sin(a) * lean,
    ];
    pushCrossedPair(
      cards,
      spec.apexCell,
      origin,
      tip,
      0.44 + rng() * 0.06,
      a * 0.35,
      spec.innerTone,
      spec.outerTone,
      0.95,
    );
  }
};

/** Builds a lush 2.5D crossed botanical shell rooted inside the sculpted voxel core (LOD0 & LOD1). */
export const buildCrownBotanicalShell = (
  leafGrid: VoxelGrid,
  spec: BotanicalShellSpec,
  swayRange: readonly [number, number],
  rng: () => number,
  densityScale = 1.0,
): BotanicalCard[] => {
  const candidates = collectPerimeterCandidates(leafGrid);
  if (candidates.length === 0) return [];
  const apexPairs = spec.apexPairs ? Math.max(1, Math.round(spec.apexPairs * densityScale)) : 0;
  const totalPairs = Math.max(2, Math.round(spec.lod0Pairs * densityScale));
  const rimPairs = Math.max(1, totalPairs - apexPairs);
  const anchors = selectStratifiedAnchors(candidates, rimPairs);
  const minSafeY = spec.pitchMode === 'shrub' ? 0.48 : 3.85;
  const cards: BotanicalCard[] = [];
  for (const anchor of anchors) {
    const pitch = pitchAngleRad(spec.pitchMode, anchor.hFrac, rng);
    const cosP = Math.cos(pitch);
    const dx = anchor.nx * cosP;
    const dy = Math.sin(pitch);
    const dz = anchor.nz * cosP;
    const span = spec.spanRange[0] + rng() * (spec.spanRange[1] - spec.spanRange[0]);
    const outProj = span - ROOT_EMBED_M;
    const [sx, sy, sz] = [
      anchor.wx + anchor.nx * 0.5 * leafGrid.size,
      anchor.wy,
      anchor.wz + anchor.nz * 0.5 * leafGrid.size,
    ];
    const origin: readonly [number, number, number] = [
      sx - dx * ROOT_EMBED_M,
      Math.max(minSafeY, sy - dy * ROOT_EMBED_M),
      sz - dz * ROOT_EMBED_M,
    ];
    const tip: readonly [number, number, number] = [
      sx + dx * outProj,
      Math.max(minSafeY, sy + dy * outProj),
      sz + dz * outProj,
    ];
    const hw = spec.halfWidthRange[0] + rng() * (spec.halfWidthRange[1] - spec.halfWidthRange[0]);
    const sway = swayRange[0] + (swayRange[1] - swayRange[0]) * (0.45 + 0.55 * anchor.hFrac);
    pushCrossedPair(
      cards,
      spec.cell,
      origin,
      tip,
      hw,
      (rng() - 0.5) * 0.24,
      spec.innerTone,
      spec.outerTone,
      sway,
    );
  }
  appendApexCrownCards(cards, leafGrid, spec, apexPairs, rng);
  return cards;
};
