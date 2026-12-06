import { buildPlacementBasements, buildPlacementSubSockets } from './planBasements';
import type {
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldStructureCatalog,
  WorldStructureRef,
} from '../contract';
import type { WorldSettlementSpec } from '../../../project/world/contract';
import {
  failWorldBounds,
  failWorldImport,
  failWorldLayout,
} from '../../../project/world/parseSpec';
import {
  doorThresholdOf,
  facingToward,
  measureSiteTerrain,
  type PlannedPlacementEntry,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import {
  fitsWithoutOverlap,
  isSiteClearOfNeighbors,
  markOverlappingParcels,
  nearestStreetElevAndDist,
  rolePreference,
} from './siteCheck';

interface BuildingRequest {
  readonly structure: string;
  readonly alias: string;
  readonly footprint: readonly [number, number];
  readonly at?: Xz;
  readonly offset?: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly span: WorldSettlementSpec['places'][number]['span'];
  readonly structureRef?: WorldStructureRef;
}

const collectRequests = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  file: string,
): {
  readonly explicit: readonly BuildingRequest[];
  readonly auto: readonly BuildingRequest[];
} => {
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
      structureRef: ref,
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
      structureRef: ref,
    };
    if (req.at || req.offset) explicit.push(req);
    else auto.push(req);
  }
  return { explicit, auto };
};

const makePlacementEntry = (
  settlementName: string,
  req: BuildingRequest,
  cx: number,
  cz: number,
  yOffset: number,
  facingDeg: number,
  padElevation: number,
  parcelId?: string,
): PlannedPlacementEntry => {
  const [rx, rz] = [Math.round(cx * 2) / 2, Math.round(cz * 2) / 2];
  const subVols = buildPlacementBasements(
    req.alias,
    req.footprint,
    req.structureRef,
    rx,
    rz,
    yOffset,
    facingDeg,
    padElevation,
  );
  const subSocks = buildPlacementSubSockets(
    req.alias,
    req.structureRef,
    rx,
    rz,
    yOffset,
    facingDeg,
    padElevation,
  );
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
    ...(subVols.length > 0 ? { subterraneanVolumes: subVols } : {}),
    ...(subSocks.length > 0 ? { subterraneanSockets: subSocks } : {}),
  };
  return {
    placement,
    doorThreshold: placement.doorThreshold!,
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
      const [cx, cz] = [origX + Math.cos(ang) * rad, origZ + Math.sin(ang) * rad];
      const facing = req.facingDeg ?? facingToward([cx, cz], plazaCenter);
      const stats = measureSiteTerrain(env, cx, cz, facing, req.footprint);
      if (stats.outOfBounds || stats.wet || stats.relief > 11.5) continue;
      if (!isSiteClearOfNeighbors(cx, cz, facing, req.footprint, entries, priorPlacements, edges)) {
        continue;
      }
      const padY = Math.round(spec.flatten.elevation ?? Math.max(env.seaLevel + 2, stats.meanH));
      return makePlacementEntry(spec.name, req, cx, cz, req.offset?.[1] ?? 0, facing, padY);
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
    const cx = req.at ? req.at[0] : spec.at[0] + (req.offset?.[0] ?? 0);
    const cz = req.at ? req.at[1] : spec.at[1] + (req.offset?.[2] ?? 0);
    const facing = req.facingDeg ?? facingToward([cx, cz], plazaCenter);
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

const tryParcelAtOffset = (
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
): PlannedPlacementEntry | null => {
  const facing = req.facingDeg ?? p.streetFacingDeg;
  const rad = (facing * Math.PI) / 180;
  const shiftIn = Math.max(0, (req.footprint[1] - p.depth) * 0.5 + 0.5);
  const cx = p.center[0] - Math.sin(rad) * shiftIn + Math.cos(rad) * latOff;
  const cz = p.center[1] - Math.cos(rad) * shiftIn - Math.sin(rad) * latOff;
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
    )
  ) {
    return null;
  }
  const padY = Math.round(spec.flatten.elevation ?? Math.max(env.seaLevel + 2, p.elevation));
  return makePlacementEntry(spec.name, req, cx, cz, req.offset?.[1] ?? 0, facing, padY, p.id);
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
    const offsets = req.footprint[0] > p.width - 0.5 ? [0, 3, -3, 5, -5] : [0];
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
): PlannedPlacementEntry | null => {
  for (let ring = 0; ring < 9; ring += 1) {
    const rad = plazaRadius + 3.5 + req.footprint[1] * 0.5 + ring * 5.5;
    for (let a = 0; a < 24; a += 1) {
      const ang = axisRad + (a / 24) * Math.PI * 2;
      const cx = plazaCenter[0] + Math.sin(ang) * rad;
      const cz = plazaCenter[1] + Math.cos(ang) * rad;
      const facing = req.facingDeg ?? facingToward([cx, cz], plazaCenter);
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
      return makePlacementEntry(spec.name, req, cx, cz, 0, facing, padY);
    }
  }
  return null;
};

const fallbackSpokePlacement = (
  spec: WorldSettlementSpec,
  req: BuildingRequest,
  plazaCenter: Xz,
  plazaRadius: number,
  axisRad: number,
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
  env: VillageTerrainEnv,
  file: string,
): PlannedPlacementEntry =>
  pickBestSpokeCandidate(
    spec,
    req,
    plazaCenter,
    plazaRadius,
    axisRad,
    entries,
    priorPlacements,
    edges,
    env,
  ) ??
  failWorldLayout(
    file,
    req.span,
    `dry site for ${req.alias} in ${spec.name}`,
    spec.village?.plan ?? 'main_street',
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
    );
    entries.push(
      snapped ??
        fallbackSpokePlacement(
          spec,
          req,
          plazaCenter,
          plazaRadius,
          axisRad,
          entries,
          priorPlacements,
          edges,
          env,
          file,
        ),
    );
  }
  return entries;
};
