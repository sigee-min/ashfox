import { alignPlacementCenter } from '../footprint';
import { buildPlacementBasements, buildPlacementSubSockets } from './planBasements';
import type {
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldStructureCatalog,
} from '../contract';
import type { WorldSettlementSpec } from '../../../project/world/contract';
import { failWorldBounds, failWorldLayout } from '../../../project/world/parseSpec';
import {
  doorThresholdOf,
  facingToward,
  measureSiteTerrain,
  snapCardinalDeg,
  type PlannedPlacementEntry,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import {
  clampPadYToStreetAndNeighbors,
  collectRequests,
  fitsWithoutOverlap,
  isSiteClearOfNeighbors,
  markOverlappingParcels,
  nearestStreetElevAndDist,
  rolePreference,
  type BuildingRequest,
  type SettlementKeepout,
} from './siteCheck';

const makePlacementEntry = (
  env: VillageTerrainEnv,
  settlementName: string,
  req: BuildingRequest,
  cx: number,
  cz: number,
  yOffset: number,
  facingDeg: number,
  padElevation: number,
  parcelId?: string,
): PlannedPlacementEntry => {
  const cardinalDeg = snapCardinalDeg(facingDeg);
  const [rx, rz] = alignPlacementCenter([cx, cz], req.footprint, cardinalDeg, -env.size / 2);
  const padY = Math.round(padElevation);
  const intYOffset = Math.round(yOffset);
  const frame = { position: [rx, padY + intYOffset, rz] as const, facingDeg: cardinalDeg };
  const subVols = buildPlacementBasements(req.alias, req.footprint, req.structureRef, frame, padY);
  const subSocks = buildPlacementSubSockets(req.alias, req.structureRef, frame);
  const door = doorThresholdOf([rx, rz], cardinalDeg, req.footprint, 1.5, req.structureRef);
  return {
    placement: {
      settlement: settlementName,
      structure: req.structure,
      alias: req.alias,
      ...frame,
      footprint: req.footprint,
      padElevation: padY,
      maxClearanceDelta: 0,
      doorThreshold: door,
      ...(parcelId ? { parcelId } : {}),
      ...(subVols.length > 0 ? { subterraneanVolumes: subVols } : {}),
      ...(subSocks.length > 0 ? { subterraneanSockets: subSocks } : {}),
    },
    doorThreshold: door,
    span: req.span,
    ...(parcelId ? { parcelId } : {}),
  };
};

const findNearestDrySite = (
  spec: WorldSettlementSpec,
  req: BuildingRequest,
  origX: number,
  origZ: number,
  plazaCenter: Xz,
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
): PlannedPlacementEntry | null => {
  for (let rad = 3; rad <= 45; rad += 3) {
    for (let a = 0; a < 16; a += 1) {
      const ang = (a / 16) * Math.PI * 2;
      const [cx, cz] = [
        Math.round(origX + Math.cos(ang) * rad),
        Math.round(origZ + Math.sin(ang) * rad),
      ];
      const facing =
        req.facingDeg !== undefined
          ? snapCardinalDeg(req.facingDeg)
          : facingToward([cx, cz], plazaCenter);
      const stats = measureSiteTerrain(env, cx, cz, facing, req.footprint);
      if (stats.outOfBounds || stats.wet || stats.relief > 11.5) continue;
      if (
        !isSiteClearOfNeighbors(env, cx, cz, facing, req.footprint, entries, priorPlacements, edges)
      ) {
        continue;
      }
      const padY = Math.round(spec.flatten.elevation ?? Math.max(env.seaLevel + 2, stats.meanH));
      return makePlacementEntry(env, spec.name, req, cx, cz, req.offset?.[1] ?? 0, facing, padY);
    }
  }
  return null;
};

const relocateExplicitSite = (
  spec: WorldSettlementSpec,
  req: BuildingRequest,
  origX: number,
  origZ: number,
  plazaCenter: Xz,
  plazaRadius: number,
  parcels: WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
  file: string,
): PlannedPlacementEntry => {
  const snapped = snapAutoBuildingToParcels(
    spec,
    req,
    parcels,
    plazaCenter,
    plazaRadius,
    entries,
    priorPlacements,
    edges,
    env,
  );
  if (snapped) return snapped;
  const found = findNearestDrySite(
    spec,
    req,
    origX,
    origZ,
    plazaCenter,
    entries,
    priorPlacements,
    edges,
    env,
  );
  return (
    found ??
    failWorldLayout(file, req.span, `building ${req.alias} on dry ground`, `(${origX}, ${origZ})`)
  );
};

const placeAuthoredRequests = (
  spec: WorldSettlementSpec,
  explicit: readonly BuildingRequest[],
  plazaCenter: Xz,
  plazaRadius: number,
  parcels: WorldCompiledParcel[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
  file: string,
): PlannedPlacementEntry[] => {
  const entries: PlannedPlacementEntry[] = [];
  for (const req of explicit) {
    const cx = Math.round(req.at ? req.at[0] : spec.at[0] + (req.offset?.[0] ?? 0));
    const cz = Math.round(req.at ? req.at[1] : spec.at[1] + (req.offset?.[2] ?? 0));
    const facing =
      req.facingDeg !== undefined
        ? snapCardinalDeg(req.facingDeg)
        : facingToward([cx, cz], plazaCenter);
    const stats = measureSiteTerrain(env, cx, cz, facing, req.footprint);
    if (stats.outOfBounds) {
      failWorldBounds(
        file,
        req.span,
        `place ${req.alias} footprint inside the ${env.size}m terrain square`,
        `(${cx}, ${cz})`,
      );
    }
    const entry = stats.wet
      ? relocateExplicitSite(
          spec,
          req,
          cx,
          cz,
          plazaCenter,
          plazaRadius,
          parcels,
          entries,
          priorPlacements,
          edges,
          env,
          file,
        )
      : makePlacementEntry(
          env,
          spec.name,
          req,
          cx,
          cz,
          req.offset?.[1] ?? 0,
          facing,
          Math.round(spec.flatten.elevation ?? Math.max(env.seaLevel + 2, stats.meanH)),
        );
    entries.push(entry);
    markOverlappingParcels(entry, req.alias, parcels);
  }
  return entries;
};

export const tryParcelAtOffset = (
  spec: WorldSettlementSpec,
  req: BuildingRequest,
  p: WorldCompiledParcel,
  latOff: number,
  plazaCenter: Xz,
  plazaRadius: number,
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
  keepouts: readonly SettlementKeepout[] = [],
): PlannedPlacementEntry | null => {
  const facing =
    req.facingDeg !== undefined
      ? snapCardinalDeg(req.facingDeg)
      : snapCardinalDeg(p.streetFacingDeg);
  const rad = (facing * Math.PI) / 180;
  const shiftIn = Math.max(0, (req.footprint[1] - p.depth) * 0.5 + 0.5);
  const cx = Math.round(p.center[0] - Math.sin(rad) * shiftIn + Math.cos(rad) * latOff);
  const cz = Math.round(p.center[1] - Math.cos(rad) * shiftIn - Math.sin(rad) * latOff);
  if (
    !fitsWithoutOverlap(
      env,
      cx,
      cz,
      facing,
      req.footprint,
      plazaCenter,
      plazaRadius,
      entries,
      priorPlacements,
      edges,
      keepouts,
      spec.flatten.elevation !== undefined ? 14 : 9.5,
    )
  ) {
    return null;
  }
  const padY =
    spec.flatten.elevation !== undefined
      ? Math.round(spec.flatten.elevation)
      : clampPadYToStreetAndNeighbors(
          Math.round(p.elevation),
          cx,
          cz,
          facing,
          req.footprint,
          edges,
          plazaCenter,
          entries,
          env,
        );
  return makePlacementEntry(env, spec.name, req, cx, cz, req.offset?.[1] ?? 0, facing, padY, p.id);
};

const snapAutoBuildingToParcels = (
  spec: WorldSettlementSpec,
  req: BuildingRequest,
  parcels: WorldCompiledParcel[],
  plazaCenter: Xz,
  plazaRadius: number,
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
  keepouts: readonly SettlementKeepout[] = [],
): PlannedPlacementEntry | null => {
  const allowFarm = /farm|barn|mill|granary/i.test(req.structure);
  const distPlaza = (p: WorldCompiledParcel) =>
    Math.hypot(p.center[0] - plazaCenter[0], p.center[1] - plazaCenter[1]);
  const candidates = parcels
    .map((p, idx) => ({ p, idx }))
    .filter(
      ({ p }) =>
        !p.occupiedBy &&
        p.parcelKind !== 'courtyard' &&
        (allowFarm || (!p.id.startsWith('blk_farm_') && p.districtRole !== 'outskirts_farmland')),
    )
    .sort(
      (a, b) =>
        rolePreference(req.structure, a.p) - rolePreference(req.structure, b.p) ||
        distPlaza(a.p) - distPlaza(b.p),
    );
  for (const { p, idx } of candidates) {
    const offsets = req.footprint[0] > p.width - 0.5 ? [0, 3, -3, 5, -5, 8, -8] : [0];
    for (const off of offsets) {
      const hit = tryParcelAtOffset(
        spec,
        req,
        p,
        off,
        plazaCenter,
        plazaRadius,
        entries,
        priorPlacements,
        edges,
        env,
        keepouts,
      );
      if (!hit) continue;
      parcels[idx] = { ...p, occupiedBy: req.alias };
      return hit;
    }
  }
  return null;
};

const pickBestSpokeCandidate = (
  spec: WorldSettlementSpec,
  req: BuildingRequest,
  plazaCenter: Xz,
  plazaRadius: number,
  axisRad: number,
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
  keepouts: readonly SettlementKeepout[] = [],
): PlannedPlacementEntry | null => {
  const maxRelief = spec.flatten.elevation !== undefined ? 14 : 9.5;
  for (let ring = 0; ring < 12; ring += 1) {
    const rad = plazaRadius + 3.5 + req.footprint[1] * 0.5 + ring * 5.5;
    for (let a = 0; a < 24; a += 1) {
      const ang = axisRad + (a / 24) * Math.PI * 2;
      const cx = Math.round(plazaCenter[0] + Math.sin(ang) * rad);
      const cz = Math.round(plazaCenter[1] + Math.cos(ang) * rad);
      const facing =
        req.facingDeg !== undefined
          ? snapCardinalDeg(req.facingDeg)
          : facingToward([cx, cz], plazaCenter);
      if (
        !fitsWithoutOverlap(
          env,
          cx,
          cz,
          facing,
          req.footprint,
          plazaCenter,
          plazaRadius,
          entries,
          priorPlacements,
          edges,
          keepouts,
          maxRelief,
        )
      )
        continue;
      const stats = measureSiteTerrain(env, cx, cz, facing, req.footprint);
      const rawY = Math.round(spec.flatten.elevation ?? Math.max(env.seaLevel + 2, stats.meanH));
      const door = doorThresholdOf([cx, cz], facing, req.footprint, 1.5);
      const st = nearestStreetElevAndDist(door, edges, plazaCenter, env);
      const maxDh = Math.max(2, Math.floor(st.dist / env.cellSize) - 2);
      const padY =
        spec.flatten.elevation !== undefined
          ? rawY
          : Math.max(env.seaLevel + 2, Math.max(st.elev - maxDh, Math.min(st.elev + maxDh, rawY)));
      return makePlacementEntry(env, spec.name, req, cx, cz, 0, facing, padY);
    }
  }
  return null;
};

interface PlacementCtx {
  readonly spec: WorldSettlementSpec;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly parcels: WorldCompiledParcel[];
  readonly entries: PlannedPlacementEntry[];
  readonly prior: readonly WorldCompiledPlacement[];
  readonly edges: readonly StreetEdge[];
  readonly env: VillageTerrainEnv;
  readonly keepouts: readonly SettlementKeepout[];
  readonly file: string;
}

const fallbackSpokePlacement = (
  ctx: PlacementCtx,
  req: BuildingRequest,
  axisRad: number,
): PlannedPlacementEntry =>
  pickBestSpokeCandidate(
    ctx.spec,
    req,
    ctx.plazaCenter,
    ctx.plazaRadius,
    axisRad,
    ctx.entries,
    ctx.prior,
    ctx.edges,
    ctx.env,
    ctx.keepouts,
  ) ??
  failWorldLayout(
    ctx.file,
    req.span,
    `dry site for ${req.alias} in ${ctx.spec.name}`,
    ctx.spec.village?.plan ?? 'main_street',
  );

/** Places all authored (`place`/`at`/`offset`) and auto-snapped explicit settlement structures. */
export const placeAllSettlementEntries = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  parcelsMutable: WorldCompiledParcel[],
  plazaCenter: Xz,
  plazaRadius: number,
  vistaAxisDeg: number,
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
  file: string,
  priorPlacements: readonly WorldCompiledPlacement[] = [],
  keepouts: readonly SettlementKeepout[] = [],
): readonly PlannedPlacementEntry[] => {
  const { explicit, auto } = collectRequests(spec, structures, file);
  const entries = placeAuthoredRequests(
    spec,
    explicit,
    plazaCenter,
    plazaRadius,
    parcelsMutable,
    priorPlacements,
    edges,
    env,
    file,
  );
  const ctx: PlacementCtx = {
    spec,
    plazaCenter,
    plazaRadius,
    parcels: parcelsMutable,
    entries,
    prior: priorPlacements,
    edges,
    env,
    keepouts,
    file,
  };
  const axisRad = (vistaAxisDeg * Math.PI) / 180;
  for (const req of auto) {
    const snapped = snapAutoBuildingToParcels(
      spec,
      req,
      parcelsMutable,
      plazaCenter,
      plazaRadius,
      entries,
      priorPlacements,
      edges,
      env,
      keepouts,
    );
    entries.push(snapped ?? fallbackSpokePlacement(ctx, req, axisRad));
  }
  return entries;
};
