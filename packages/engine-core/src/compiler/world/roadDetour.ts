import type { ResolvedBridgePlan } from './bridgeSynth';
import { gridWorldCoord, sampleGridBilinear } from './noise';
import { isWaterCell, worldGridIndex } from './walkability';

export type Pt2 = readonly [number, number];

export interface SwitchbackOpts {
  readonly waypoints: readonly Pt2[];
  readonly maxSlope: number;
  readonly roadWidth: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly roadMask?: Float32Array;
  readonly buildings: Uint8Array;
  readonly repulsionMask?: Uint8Array;
  readonly otherBridges?: readonly {
    readonly x: number;
    readonly z: number;
    readonly span: number;
    readonly width: number;
  }[];
  readonly zones?: readonly {
    readonly minX: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxZ: number;
  }[];
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

export const isNearBridge = (p: Pt2, b: ResolvedBridgePlan): boolean => {
  const dx = p[0] - b.at[0];
  const dz = p[1] - b.at[1];
  const along = Math.abs(dx * b.direction[0] + dz * b.direction[1]);
  const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
  return along <= b.span * 0.5 + 2.5 && across <= b.width * 0.5 + 2.5;
};

export const arcLength2d = (pts: readonly Pt2[]): number => {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  }
  return sum;
};

export const sampleSafeElev = (p: Pt2, opts: SwitchbackOpts): number => {
  const idx = worldGridIndex(opts, p[0], p[1]);
  const raw = sampleGridBilinear(opts.heights, opts.gridSize, opts.size, p[0], p[1]);
  const wet = isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx);
  if (wet) return raw;
  const wl = opts.waterLevel[idx]! > -1e5 ? opts.waterLevel[idx]! + 1.0 : -1e6;
  const floor = Math.max(opts.floodFloor?.[idx] ?? -1e6, wl, opts.seaLevel + 1.0);
  return Math.max(raw, floor);
};

const isNearAnyDeck = (x: number, z: number, list?: SwitchbackOpts['otherBridges']): boolean =>
  Boolean(list?.some((b) => Math.hypot(x - b.x, z - b.z) <= b.span * 0.5 + b.width * 0.5 + 4.0));

const isCellClearForDetour = (
  x: number,
  z: number,
  maxBandY: number,
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): boolean => {
  const lim = opts.size * 0.5 - 8;
  if (Math.abs(x) > lim || Math.abs(z) > lim) return false;
  if (isNearAnyDeck(x, z, opts.otherBridges)) return false;
  if (plans.some((b) => isNearBridge([x, z], b))) return false;
  if (
    opts.zones?.some(
      (zn) => x >= zn.minX - 2 && x <= zn.maxX + 2 && z >= zn.minZ - 2 && z <= zn.maxZ + 2,
    )
  ) {
    return false;
  }
  const idx = worldGridIndex(opts, x, z);
  if (
    opts.buildings[idx] === 1 ||
    opts.lockedPads[idx] === 1 ||
    opts.repulsionMask?.[idx] === 1 ||
    (opts.roadMask?.[idx] ?? 0) >= 0.5
  ) {
    return false;
  }
  if (isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, idx)) return false;
  if ((opts.floodFloor?.[idx] ?? -1e6) > maxBandY) return false;
  return opts.riverMask[idx]! < 0.08;
};

const isRoadBandClear = (
  px: number,
  pz: number,
  maxBandY: number,
  opts: SwitchbackOpts,
): boolean => {
  const radCells = Math.max(1, Math.ceil((opts.roadWidth * 0.45) / opts.cellSize));
  const half = opts.size * 0.5;
  const gx = Math.round((px + half) / opts.cellSize);
  const gz = Math.round((pz + half) / opts.cellSize);
  for (let dz = -radCells; dz <= radCells; dz += 1) {
    const nz = Math.max(0, Math.min(opts.gridSize - 1, gz + dz));
    const wz = gridWorldCoord(nz, opts.gridSize, opts.size);
    for (let dx = -radCells; dx <= radCells; dx += 1) {
      const nx = Math.max(0, Math.min(opts.gridSize - 1, gx + dx));
      const wx = gridWorldCoord(nx, opts.gridSize, opts.size);
      if (Math.hypot(wx - px, wz - pz) > opts.roadWidth * 0.45) continue;
      const nIdx = nz * opts.gridSize + nx;
      if (
        opts.buildings[nIdx] === 1 ||
        opts.lockedPads[nIdx] === 1 ||
        opts.repulsionMask?.[nIdx] === 1 ||
        (opts.roadMask?.[nIdx] ?? 0) >= 0.5 ||
        isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, nIdx) ||
        (opts.floodFloor?.[nIdx] ?? -1e6) > maxBandY
      ) {
        return false;
      }
    }
  }
  return true;
};

const isDetourStepClear = (
  pt: Pt2,
  startPt: Pt2,
  endPt: Pt2,
  endGuard: number,
  minSelfDist: number,
  maxBandY: number,
  otherPts: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): 'skip' | 'ok' | 'bad' => {
  const [px, pz] = pt;
  if (isNearAnyDeck(px, pz, opts.otherBridges)) return 'bad';
  if (
    Math.hypot(px - startPt[0], pz - startPt[1]) < endGuard ||
    Math.hypot(px - endPt[0], pz - endPt[1]) < endGuard
  ) {
    return 'skip';
  }
  if (plans.some((b) => isNearBridge(pt, b))) return 'bad';
  if (!isCellClearForDetour(px, pz, maxBandY, plans, opts)) return 'bad';
  if (otherPts.some((o) => Math.hypot(o[0] - px, o[1] - pz) < minSelfDist)) return 'bad';
  return isRoadBandClear(px, pz, maxBandY, opts) ? 'ok' : 'bad';
};

const scoreDetourPts = (
  cand: readonly Pt2[],
  yA: number,
  yB: number,
  otherPts: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): number | null => {
  const endGuard = opts.roadWidth * 0.8 + 2.5;
  const minSelfDist = opts.roadWidth * 1.4 + 2.0;
  const maxBandY = Math.max(yA, yB) + 2.5;
  const [startPt, endPt] = [cand[0]!, cand[cand.length - 1]!];
  const guardOthers = otherPts.filter(
    (o) =>
      Math.hypot(o[0] - startPt[0], o[1] - startPt[1]) > minSelfDist + 4 &&
      Math.hypot(o[0] - endPt[0], o[1] - endPt[1]) > minSelfDist + 4,
  );
  let [maxDev, lockedPen] = [0, 0];
  for (let i = 1; i < cand.length - 1; i += 1) {
    const status = isDetourStepClear(
      cand[i]!,
      startPt,
      endPt,
      endGuard,
      minSelfDist,
      maxBandY,
      guardOthers,
      plans,
      opts,
    );
    if (status === 'bad') return null;
    if (status === 'skip') continue;
    const [px, pz] = cand[i]!;
    const yCur = sampleSafeElev(cand[i]!, opts);
    if (opts.lockedPads[worldGridIndex(opts, px, pz)] === 1) lockedPen += 25;
    maxDev = Math.max(maxDev, Math.abs(yCur - (yA + (yB - yA) * (i / (cand.length - 1)))));
  }
  return maxDev + lockedPen;
};

const buildBentCandidate = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  amp: number,
): Pt2[] => {
  const n = span.length - 1;
  return span.map((p, i) => {
    if (i === 0 || i === n) return p;
    const t = i / n;
    const s = Math.sin(Math.PI * t);
    const off = amp * s * s * Math.sin(waves * Math.PI * t);
    return [p[0] + nx * off, p[1] + nz * off] as const;
  });
};

const buildChordCurve = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  amp: number,
  oneSided = false,
): Pt2[] => {
  const [a, b] = [span[0]!, span[span.length - 1]!];
  const n = Math.max(
    span.length - 1,
    Math.ceil((Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.abs(amp) * 2.8) / 1.25),
  );
  const out: Pt2[] = [a];
  for (let i = 1; i < n; i += 1) {
    const t = i / n;
    const s = Math.sin(Math.PI * t);
    const wave =
      oneSided && waves >= 3
        ? 0.5 - 0.5 * Math.cos(2 * waves * Math.PI * t)
        : oneSided
          ? 0.55 - 0.45 * Math.cos(2 * waves * Math.PI * t)
          : Math.sin(waves * Math.PI * t);
    const off = amp * (oneSided && waves >= 3 ? s : s * s) * wave;
    out.push([a[0] + (b[0] - a[0]) * t + nx * off, a[1] + (b[1] - a[1]) * t + nz * off]);
  }
  out.push(b);
  return out;
};

const resolveAmpConfig = (
  chord: number,
  maxSlope: number,
): { readonly maxAmp: number; readonly amps: readonly number[] } => {
  if (maxSlope > 0.3) {
    return {
      maxAmp: Math.max(18, chord * 0.95),
      amps: [6, 10, 14, 16, 18, 22, 28, 36, 44],
    };
  }
  if (maxSlope < 0.3) {
    return {
      maxAmp: Math.max(56, Math.min(80, chord * 2.6)),
      amps: [6, 10, 14, 18, 22, 28, 34, 40, 44, 47, 50, 53, 56, 62, 70, 80],
    };
  }
  return { maxAmp: 44, amps: [6, 10, 14, 16, 18, 22, 28, 36, 44] };
};

const buildAmpCandidates = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  amp: number,
  maxSlope: number,
): readonly Pt2[][] => {
  if (maxSlope > 0.3) {
    return [
      buildChordCurve(span, nx, nz, waves, amp),
      buildBentCandidate(span, nx, nz, waves, amp),
    ];
  }
  if (maxSlope === 0.3) return [buildBentCandidate(span, nx, nz, waves, amp)];
  if (waves >= 3) return [buildChordCurve(span, nx, nz, waves, amp, true)];
  const base = [
    buildBentCandidate(span, nx, nz, waves, amp),
    buildChordCurve(span, nx, nz, waves, amp),
  ];
  return waves === 2 ? [...base, buildChordCurve(span, nx, nz, waves, amp, true)] : base;
};

const pickAmpCandidate = (
  span: readonly Pt2[],
  nx: number,
  nz: number,
  waves: number,
  neededLen: number,
  yA: number,
  yB: number,
  otherPts: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): { readonly cand: readonly Pt2[]; readonly score: number } | null => {
  const [a, b] = [span[0]!, span[span.length - 1]!];
  const { maxAmp, amps } = resolveAmpConfig(Math.hypot(b[0] - a[0], b[1] - a[1]), opts.maxSlope);
  for (const amp of amps) {
    if (amp > maxAmp) break;
    for (const cand of buildAmpCandidates(span, nx, nz, waves, amp, opts.maxSlope)) {
      if (arcLength2d(cand) < neededLen) continue;
      const score = scoreDetourPts(cand, yA, yB, otherPts, plans, opts);
      if (score !== null) return { cand, score };
    }
  }
  return null;
};

const searchWaves = (
  span: readonly Pt2[],
  neededLen: number,
  yA: number,
  yB: number,
  otherPts: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
  waveList: readonly number[],
): readonly Pt2[] | null => {
  const [a, b] = [span[0]!, span[span.length - 1]!];
  const chord = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const [ux, uz] = [-(b[1] - a[1]) / chord, (b[0] - a[0]) / chord];
  let bestSpan: readonly Pt2[] | null = null;
  let bestScore = Infinity;
  for (const waves of waveList) {
    for (const sign of [1, -1]) {
      const pick = pickAmpCandidate(
        span,
        ux * sign,
        uz * sign,
        waves,
        neededLen,
        yA,
        yB,
        otherPts,
        plans,
        opts,
      );
      if (pick && pick.score < bestScore) {
        bestScore = pick.score;
        bestSpan = pick.cand;
      }
    }
  }
  return bestSpan;
};

/** Selects the lowest-deviation dry S-curve or switchback detour meeting `neededLen`. */
export const pickGentleDetour = (
  span: readonly Pt2[],
  neededLen: number,
  yA: number,
  yB: number,
  otherPts: readonly Pt2[],
  plans: readonly ResolvedBridgePlan[],
  opts: SwitchbackOpts,
): readonly Pt2[] =>
  searchWaves(span, neededLen, yA, yB, otherPts, plans, opts, [1, 2]) ??
  (opts.maxSlope < 0.3 ? searchWaves(span, neededLen, yA, yB, otherPts, plans, opts, [3]) : null) ??
  span;
