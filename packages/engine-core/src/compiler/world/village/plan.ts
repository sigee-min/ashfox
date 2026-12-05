import type { WorldSettlementSpec, WorldSourceUnit } from '../../../project/world/contract';
import { failWorldImport, failWorldLayout } from '../../../project/world/parseSpec';
import type { WorldCompiledPlacement, WorldStructureCatalog } from '../contract';
import { placementsOverlap } from '../footprint';
import { sampleGridBilinear } from '../noise';
import {
  distToPlacementBox,
  doorThresholdOf,
  isPointDryAndInBounds,
  measureSiteTerrain,
  type PlannedPlacementEntry,
  type PlannedVillage,
  type VillageTerrainEnv,
  type Xz,
} from './contract';

import { autoOrientForPlan, buildCandidateOffsets, idealSlotForPlan } from './slots';

interface BuildingRequest {
  readonly structure: string;
  readonly alias: string;
  readonly footprint: readonly [number, number];
  readonly at?: Xz;
  readonly offset?: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly span: WorldSettlementSpec['places'][number]['span'];
}

const waypointPos = (
  ref: WorldSourceUnit['roads'][number]['from'],
  source: WorldSourceUnit,
): Xz | null => {
  if (ref.kind === 'point') return ref.at;
  const s = source.settlements.find((it) => it.name === ref.name);
  if (s) return s.at;
  const r = source.regions.find((it) => it.name === ref.name);
  return r ? r.at : null;
};

const pushAdjacentDirs = (
  refs: readonly WorldSourceUnit['roads'][number]['from'][],
  idx: number,
  source: WorldSourceUnit,
  center: Xz,
  dirs: Xz[],
): void => {
  for (const adj of [refs[idx - 1], refs[idx + 1]]) {
    const pt = adj ? waypointPos(adj, source) : null;
    if (!pt) continue;
    const len = Math.hypot(pt[0] - center[0], pt[1] - center[1]);
    if (len > 1e-3) dirs.push([(pt[0] - center[0]) / len, (pt[1] - center[1]) / len]);
  }
};

const collectIncomingDirs = (source: WorldSourceUnit, name: string, center: Xz): Xz[] => {
  const dirs: Xz[] = [];
  for (const path of [...source.roads, ...source.routes]) {
    if ('kind' in path && path.kind === 'ferry') continue;
    const refs = [path.from, ...path.through, path.to];
    refs.forEach((cur, i) => {
      if (cur.kind === 'anchor' && cur.name === name) {
        pushAdjacentDirs(refs, i, source, center, dirs);
      }
    });
  }
  return dirs;
};

const resolvePlazaCenter = (
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  file: string,
): Xz => {
  if (isPointDryAndInBounds(env, spec.at[0], spec.at[1], 4)) return spec.at;
  for (let rad = 2; rad <= 16; rad += 2) {
    for (let a = 0; a < 12; a += 1) {
      const ang = (a / 12) * Math.PI * 2;
      const cx = spec.at[0] + Math.cos(ang) * rad;
      const cz = spec.at[1] + Math.sin(ang) * rad;
      if (isPointDryAndInBounds(env, cx, cz, 4)) return [cx, cz];
    }
  }
  return failWorldLayout(
    file,
    spec.village?.buildings[0]?.span ?? {
      start: { offset: 0, line: 1, column: 1 },
      end: { offset: 0, line: 1, column: 1 },
    },
    `dry terrain site near settlement ${spec.name}`,
    `(${spec.at[0]}, ${spec.at[1]})`,
  );
};

const sampleTerrainAxis = (
  env: VillageTerrainEnv,
  center: Xz,
  dirs: readonly Xz[],
  spec: WorldSettlementSpec,
): number => {
  if (dirs.length > 0) return Math.atan2(dirs[0]![0], dirs[0]![1]);
  const explicitFacings = [
    ...spec.places.map((p) => p.facingDeg),
    ...(spec.village?.buildings ?? []).flatMap((b) =>
      b.facingDeg !== undefined && (b.at || b.offset) ? [b.facingDeg] : [],
    ),
  ];
  if (explicitFacings.length >= 2) {
    let cos2 = 0;
    let sin2 = 0;
    for (const deg of explicitFacings) {
      const a = (deg * Math.PI) / 180;
      cos2 += Math.cos(2 * a);
      sin2 += Math.sin(2 * a);
    }
    if (Math.hypot(cos2, sin2) > 0.25) {
      // Street runs perpendicular to the dominant building facing axis.
      return Math.atan2(sin2, cos2) * 0.5 + Math.PI * 0.5;
    }
  }
  const d = 8;
  const gx =
    sampleGridBilinear(env.baseHeights, env.gridSize, env.size, center[0] + d, center[1]) -
    sampleGridBilinear(env.baseHeights, env.gridSize, env.size, center[0] - d, center[1]);
  const gz =
    sampleGridBilinear(env.baseHeights, env.gridSize, env.size, center[0], center[1] + d) -
    sampleGridBilinear(env.baseHeights, env.gridSize, env.size, center[0], center[1] - d);
  return Math.hypot(gx, gz) > 0.4 ? Math.atan2(-gz, gx) : 0;
};

const hitsIncomingCorridor = (
  cand: Pick<WorldCompiledPlacement, 'position' | 'facingDeg' | 'footprint'>,
  plazaCenter: Xz,
  plazaRadius: number,
  incomingDirs: readonly Xz[],
): boolean => {
  for (const dir of incomingDirs) {
    for (let d = plazaRadius; d <= plazaRadius + 28; d += 2.5) {
      const px = plazaCenter[0] + dir[0] * d;
      const pz = plazaCenter[1] + dir[1] * d;
      if (distToPlacementBox(cand, px, pz) < 3.0) return true;
    }
  }
  return false;
};

const overlapsWithMargin = (
  cand: Pick<WorldCompiledPlacement, 'position' | 'facingDeg' | 'footprint'>,
  placed: readonly PlannedPlacementEntry[],
  margin: number,
): boolean => {
  const padded = {
    ...cand,
    footprint: [cand.footprint[0] + margin, cand.footprint[1] + margin] as const,
  };
  return placed.some((e) => placementsOverlap(padded, e.placement));
};

const evaluateCandidate = (
  env: VillageTerrainEnv,
  req: BuildingRequest,
  cx: number,
  cz: number,
  facingDeg: number,
  plazaCenter: Xz,
  plazaRadius: number,
  placed: readonly PlannedPlacementEntry[],
  incomingDirs: readonly Xz[],
  maxRelief: number,
): { readonly stats: ReturnType<typeof measureSiteTerrain>; readonly ok: boolean } => {
  const cand = { position: [cx, 0, cz] as const, facingDeg, footprint: req.footprint };
  const stats = measureSiteTerrain(env, cx, cz, facingDeg, req.footprint);
  if (stats.outOfBounds || stats.wet || stats.relief > maxRelief) {
    return { stats, ok: false };
  }
  if (distToPlacementBox(cand, plazaCenter[0], plazaCenter[1]) < plazaRadius + 1.0) {
    return { stats, ok: false };
  }
  if (overlapsWithMargin(cand, placed, 3.4)) return { stats, ok: false };
  if (hitsIncomingCorridor(cand, plazaCenter, plazaRadius, incomingDirs)) {
    return { stats, ok: false };
  }
  return { stats, ok: true };
};

const makePlacementEntry = (
  settlementName: string,
  req: BuildingRequest,
  cx: number,
  cz: number,
  yOffset: number,
  facingDeg: number,
  padElevation: number,
): PlannedPlacementEntry => {
  const rx = Math.round(cx * 2) / 2;
  const rz = Math.round(cz * 2) / 2;
  const placement: WorldCompiledPlacement = {
    settlement: settlementName,
    structure: req.structure,
    alias: req.alias,
    position: [rx, padElevation + yOffset, rz],
    facingDeg,
    footprint: req.footprint,
    padElevation,
    maxClearanceDelta: 0,
    doorThreshold: doorThresholdOf([rx, rz], facingDeg, req.footprint, 1.5),
  };
  return { placement, doorThreshold: placement.doorThreshold!, span: req.span };
};

interface AutoPlaceParams {
  readonly settlementName: string;
  readonly plan: PlannedVillage['plan'];
  readonly req: BuildingRequest;
  readonly slotIdx: number;
  readonly autoTotal: number;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly axisRad: number;
  readonly incomingDirs: readonly Xz[];
  readonly placed: readonly PlannedPlacementEntry[];
  readonly env: VillageTerrainEnv;
  readonly explicitElevation: number | undefined;
  readonly file: string;
}

const pickBestSite = (
  p: AutoPlaceParams,
  idealPos: Xz,
  plazaH: number,
): { pos: Xz; facing: number; meanH: number; score: number } | null => {
  const diag = Math.hypot(p.req.footprint[0], p.req.footprint[1]);
  const maxRelief =
    p.plan === 'hillside'
      ? Math.min(11, Math.max(6.5, diag * 0.58))
      : Math.min(8.5, Math.max(5.0, diag * 0.45));
  const elevWeight = p.plan === 'hillside' ? 0.6 : 1.4;
  let best: { pos: Xz; facing: number; meanH: number; score: number } | null = null;
  for (const pos of buildCandidateOffsets(idealPos, p.plazaCenter)) {
    const facing = p.req.facingDeg ?? autoOrientForPlan(p.plan, pos, p.plazaCenter, p.axisRad);
    const res = evaluateCandidate(
      p.env,
      p.req,
      pos[0],
      pos[1],
      facing,
      p.plazaCenter,
      p.plazaRadius,
      p.placed,
      p.incomingDirs,
      maxRelief,
    );
    if (!res.ok) continue;
    const score =
      Math.hypot(pos[0] - idealPos[0], pos[1] - idealPos[1]) +
      res.stats.relief * 2.2 +
      Math.abs(res.stats.meanH - plazaH) * elevWeight;
    if (!best || score < best.score) {
      best = { pos, facing, meanH: res.stats.meanH, score };
      if (score < 1.5) break;
    }
  }
  return best;
};

const placeAutoBuilding = (p: AutoPlaceParams): PlannedPlacementEntry => {
  const ideal = idealSlotForPlan(
    p.plan,
    p.slotIdx,
    p.autoTotal,
    p.plazaCenter,
    p.plazaRadius,
    p.axisRad,
    p.req.footprint,
    p.incomingDirs,
  );
  const rawPlazaH = sampleGridBilinear(
    p.env.baseHeights,
    p.env.gridSize,
    p.env.size,
    p.plazaCenter[0],
    p.plazaCenter[1],
  );
  const plazaH = p.explicitElevation ?? Math.max(p.env.seaLevel + 2, rawPlazaH);
  const best = pickBestSite(p, ideal.pos, plazaH);
  if (!best) {
    return failWorldLayout(
      p.file,
      p.req.span,
      `dry non-overlapping site for building ${p.req.alias} in ${p.settlementName}`,
      `plan ${p.plan}`,
    );
  }
  const padY = Math.round(p.explicitElevation ?? Math.max(p.env.seaLevel + 2, best.meanH));
  return makePlacementEntry(
    p.settlementName,
    p.req,
    best.pos[0],
    best.pos[1],
    0,
    best.facing,
    padY,
  );
};

const collectRequests = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  file: string,
): { readonly explicit: readonly BuildingRequest[]; readonly auto: readonly BuildingRequest[] } => {
  const explicit: BuildingRequest[] = [];
  const auto: BuildingRequest[] = [];
  const resolveRef = (alias: string, span: BuildingRequest['span']) =>
    structures.get(alias) ??
    failWorldImport(file, span, 'resolved structure import', alias, [...structures.keys()]);
  for (const p of spec.places) {
    const ref = resolveRef(p.structure, p.span);
    explicit.push({
      structure: ref.id,
      alias: p.alias,
      footprint: [ref.size[0], ref.size[2]],
      offset: p.offset,
      facingDeg: p.facingDeg,
      span: p.span,
    });
  }
  for (const b of spec.village?.buildings ?? []) {
    const ref = resolveRef(b.structure, b.span);
    const req: BuildingRequest = {
      structure: ref.id,
      alias: b.alias,
      footprint: [ref.size[0], ref.size[2]],
      ...(b.at ? { at: b.at } : {}),
      ...(b.offset ? { offset: b.offset } : {}),
      ...(b.facingDeg !== undefined ? { facingDeg: b.facingDeg } : {}),
      span: b.span,
    };
    if (req.at || req.offset) explicit.push(req);
    else auto.push(req);
  }
  return { explicit, auto };
};

const placeExplicitRequests = (
  spec: WorldSettlementSpec,
  explicit: readonly BuildingRequest[],
  plazaCenter: Xz,
  axisRad: number,
  env: VillageTerrainEnv,
  file: string,
): PlannedPlacementEntry[] => {
  const entries: PlannedPlacementEntry[] = [];
  const plan = spec.village!.plan;
  for (const req of explicit) {
    const cx = req.at ? req.at[0] : spec.at[0] + (req.offset?.[0] ?? 0);
    const cz = req.at ? req.at[1] : spec.at[1] + (req.offset?.[2] ?? 0);
    const yOff = req.offset?.[1] ?? 0;
    const facing = req.facingDeg ?? autoOrientForPlan(plan, [cx, cz], plazaCenter, axisRad);
    const stats = measureSiteTerrain(env, cx, cz, facing, req.footprint);
    if (stats.wet) {
      failWorldLayout(file, req.span, `building ${req.alias} on dry ground`, `(${cx}, ${cz})`);
    }
    const padY = Math.round(spec.flatten.elevation ?? Math.max(env.seaLevel + 2, stats.meanH));
    entries.push(makePlacementEntry(spec.name, req, cx, cz, yOff, facing, padY));
  }
  return entries;
};

const computeVillageRadius = (
  entries: readonly PlannedPlacementEntry[],
  plazaCenter: Xz,
  minRadius: number,
): number => {
  const reach = entries.reduce(
    (best, e) =>
      Math.max(
        best,
        Math.hypot(
          e.placement.position[0] - plazaCenter[0],
          e.placement.position[2] - plazaCenter[1],
        ) +
          Math.hypot(e.placement.footprint[0], e.placement.footprint[1]) * 0.5 +
          4,
      ),
    minRadius,
  );
  return Math.round(reach);
};

const placeAllVillageBuildings = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  plazaCenter: Xz,
  plazaRadius: number,
  axisRad: number,
  incomingDirs: readonly Xz[],
  env: VillageTerrainEnv,
  file: string,
): readonly PlannedPlacementEntry[] => {
  const { explicit, auto } = collectRequests(spec, structures, file);
  const entries = placeExplicitRequests(spec, explicit, plazaCenter, axisRad, env, file);
  auto.forEach((req, idx) =>
    entries.push(
      placeAutoBuilding({
        settlementName: spec.name,
        plan: spec.village!.plan,
        req,
        slotIdx: idx,
        autoTotal: auto.length,
        plazaCenter,
        plazaRadius,
        axisRad,
        incomingDirs,
        placed: entries,
        env,
        explicitElevation: spec.flatten.elevation,
        file,
      }),
    ),
  );
  return entries;
};

/** Plans declarative village spatial layout, frontage orientation, and per-building contour heights. */
export const planVillageLayout = (
  source: WorldSourceUnit,
  spec: WorldSettlementSpec,
  env: VillageTerrainEnv,
  structures: WorldStructureCatalog,
  defaultDressing: PlannedVillage['dressing'],
  file: string,
): PlannedVillage => {
  const v = spec.village!;
  const plazaCenter = resolvePlazaCenter(spec, env, file);
  const plazaRadius = v.center === 'none' ? 5 : 6.5;
  const incomingDirs = collectIncomingDirs(source, spec.name, plazaCenter);
  const axisRad = sampleTerrainAxis(env, plazaCenter, incomingDirs, spec);
  const entries = placeAllVillageBuildings(
    spec,
    structures,
    plazaCenter,
    plazaRadius,
    axisRad,
    incomingDirs,
    env,
    file,
  );
  const rawH = sampleGridBilinear(
    env.baseHeights,
    env.gridSize,
    env.size,
    plazaCenter[0],
    plazaCenter[1],
  );
  const radius = computeVillageRadius(entries, plazaCenter, spec.radius);
  const safeZone =
    spec.safeZone > spec.radius * 1.25
      ? spec.safeZone
      : Math.min(radius + 2, Math.max(spec.safeZone, 36));
  return {
    name: spec.name,
    at: spec.at,
    radius,
    safeZone,
    plan: v.plan,
    center: v.center,
    dressing: v.dressing ?? defaultDressing,
    plazaCenter,
    plazaRadius,
    plazaElevation: Math.round(spec.flatten.elevation ?? Math.max(env.seaLevel + 2, rawH)),
    mainAxisDeg: ((axisRad * 180) / Math.PI + 360) % 360,
    entries,
    incomingDirections: incomingDirs,
    ...(spec.flatten.elevation !== undefined ? { explicitElevation: spec.flatten.elevation } : {}),
    blendWidth: Math.max(3.5, Math.min(8, spec.flatten.blend * 0.4)),
  };
};
