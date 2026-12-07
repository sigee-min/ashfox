import { compareText } from '@ashfox/internal-contracts';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldSettlementSpec } from '../../../project/world/contract';
import type {
  CivilRegime,
  WorldBoxCollider,
  WorldCompiledFarmPlot,
  WorldCompiledFortification,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldCompiledRetainingWall,
  WorldStructureCatalog,
  WorldStructureRef,
} from '../contract';
import {
  distToSegment2d,
  hash2d,
  snapCardinalDeg,
  type PlannedPlacementEntry,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { tryParcelAtOffset } from './planRequests';
import { CIVIL_REGIME_PROFILES } from './regime';
import {
  markOverlappingParcels,
  nearestStreetElevAndDist,
  rolePreference,
  type BuildingRequest,
  type SettlementKeepout,
} from './siteCheck';

/** Authored road/bridge clearance segment to keep infill lots off roadways. */
export interface RoadCorridorSeg {
  readonly a: Xz;
  readonly b: Xz;
  readonly halfClear: number;
}

const DEFAULT_INFILL_SPAN: SourceSpan = {
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
};

const NON_INFILL_STRUCTURE_RE = /gate|watchtower|tower|camp|fort|wall|ruin/i;

interface InfillCandidate {
  readonly key: string;
  readonly ref: WorldStructureRef;
}

const collectInfillPool = (structures: WorldStructureCatalog): readonly InfillCandidate[] => {
  const sorted = [...structures.entries()].sort((a, b) => compareText(a[0], b[0]));
  const seenIds = new Set<string>();
  const all: InfillCandidate[] = [];
  for (const [key, ref] of sorted) {
    if (seenIds.has(ref.id)) continue;
    seenIds.add(ref.id);
    all.push({ key, ref });
  }
  const buildings = all.filter((c) => !NON_INFILL_STRUCTURE_RE.test(c.ref.id));
  return buildings.length > 0 ? buildings : all;
};

const rankPoolForParcel = (
  pool: readonly InfillCandidate[],
  parcel: WorldCompiledParcel,
  h: number,
): readonly InfillCandidate[] => {
  const scored = pool.map((candidate) => ({
    candidate,
    pref: Math.min(rolePreference(candidate.key, parcel), rolePreference(candidate.ref.id, parcel)),
  }));
  const bestPref = Math.min(...scored.map((s) => s.pref));
  const primary = scored.filter((s) => s.pref <= bestPref + 1).map((s) => s.candidate);
  const rest = scored.filter((s) => s.pref > bestPref + 1).map((s) => s.candidate);
  const rot = primary.length > 0 ? Math.floor(h * 97) % primary.length : 0;
  return [...primary.slice(rot), ...primary.slice(0, rot), ...rest];
};

const isClearOfCorridorsAndPerimeter = (
  cx: number,
  cz: number,
  footprint: readonly [number, number],
  corridors: readonly RoadCorridorSeg[],
  perimeter: readonly Xz[],
  fortified: boolean,
): boolean => {
  const rad = Math.max(footprint[0], footprint[1]) * 0.5 + 1.5;
  for (const c of corridors) {
    if (distToSegment2d([cx, cz], c.a, c.b) < c.halfClear + rad) return false;
  }
  if (!fortified || perimeter.length < 3) return true;
  for (let i = 0; i < perimeter.length; i += 1) {
    const a = perimeter[i]!;
    const b = perimeter[(i + 1) % perimeter.length]!;
    if (distToSegment2d([cx, cz], a, b) < rad + 2.5) return false;
  }
  return true;
};

interface ParcelInfillInput {
  readonly spec: WorldSettlementSpec;
  readonly structures: WorldStructureCatalog;
  readonly parcels: WorldCompiledParcel[];
  readonly entries: PlannedPlacementEntry[];
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly edges: readonly StreetEdge[];
  readonly perimeter: readonly Xz[];
  readonly fortified: boolean;
  readonly env: VillageTerrainEnv;
  readonly priorPlacements: readonly WorldCompiledPlacement[];
  readonly keepouts: readonly SettlementKeepout[];
  readonly corridors: readonly RoadCorridorSeg[];
}

const shiftPlacementElevation = (
  placement: WorldCompiledPlacement,
  clampedY: number,
): WorldCompiledPlacement => {
  const dy = clampedY - placement.padElevation;
  if (dy === 0) return placement;
  const [cx, py, cz] = placement.position;
  return {
    ...placement,
    padElevation: clampedY,
    position: [cx, py + dy, cz] as const,
    ...(placement.subterraneanVolumes
      ? {
          subterraneanVolumes: placement.subterraneanVolumes.map((v) => ({
            ...v,
            minY: v.minY + dy,
            maxY: v.maxY + dy,
          })),
        }
      : {}),
    ...(placement.subterraneanSockets
      ? {
          subterraneanSockets: placement.subterraneanSockets.map((s) => ({
            ...s,
            position: [s.position[0], s.position[1] + dy, s.position[2]] as const,
          })),
        }
      : {}),
  };
};

const adjustInfillElevation = (
  input: ParcelInfillInput,
  hit: PlannedPlacementEntry,
): PlannedPlacementEntry | null => {
  const [cx, , cz] = hit.placement.position;
  if (
    !isClearOfCorridorsAndPerimeter(
      cx,
      cz,
      hit.placement.footprint,
      input.corridors,
      input.perimeter,
      input.fortified,
    )
  ) {
    return null;
  }
  const st = nearestStreetElevAndDist(hit.doorThreshold, input.edges, input.plazaCenter, input.env);
  const maxStepDh = Math.max(0, Math.floor(st.dist / input.env.cellSize) - 1);
  const clampedY = Math.max(
    st.elev - maxStepDh,
    Math.min(st.elev + maxStepDh, hit.placement.padElevation),
  );
  if (clampedY === hit.placement.padElevation) return hit;
  if (Math.abs(clampedY - hit.placement.padElevation) > 2 || clampedY < input.env.seaLevel + 2) {
    return null;
  }
  return { ...hit, placement: shiftPlacementElevation(hit.placement, clampedY) };
};

const tryPlaceInfillRef = (
  input: ParcelInfillInput,
  parcel: WorldCompiledParcel,
  candidate: InfillCandidate,
  span: SourceSpan,
): PlannedPlacementEntry | null => {
  const req: BuildingRequest = {
    structure: candidate.key,
    alias: `lot_${parcel.id}`,
    footprint: [candidate.ref.size[0], candidate.ref.size[2]],
    span,
    structureRef: candidate.ref,
  };
  const offsets = req.footprint[0] > parcel.width - 0.5 ? [0, 3, -3, 5, -5] : [0];
  for (const off of offsets) {
    const hit = tryParcelAtOffset(
      input.spec,
      req,
      parcel,
      off,
      input.plazaCenter,
      input.plazaRadius,
      input.entries,
      input.priorPlacements,
      input.edges,
      input.env,
      input.keepouts,
    );
    const adjusted = hit ? adjustInfillElevation(input, hit) : null;
    if (adjusted) return adjusted;
  }
  return null;
};

const fillSingleParcel = (
  input: ParcelInfillInput,
  pool: readonly InfillCandidate[],
  span: SourceSpan,
  idx: number,
): void => {
  const parcel = input.parcels[idx]!;
  if (parcel.occupiedBy || parcel.parcelKind === 'courtyard') return;
  const h = hash2d(parcel.center[0], parcel.center[1], 103);
  if (parcel.parcelKind === 'farmland_plot' && h > 0.25) return;
  if (input.fortified && parcel.districtRole === 'outskirts_farmland') return;
  for (const candidate of rankPoolForParcel(pool, parcel, h)) {
    const hit = tryPlaceInfillRef(input, parcel, candidate, span);
    if (!hit) continue;
    input.parcels[idx] = { ...parcel, occupiedBy: hit.placement.alias };
    markOverlappingParcels(hit, hit.placement.alias, input.parcels);
    input.entries.push(hit);
    return;
  }
};

/** Fills unoccupied village parcels with real compiled `Structure` assets (with full interiors). */
export const infillVillageParcels = (input: ParcelInfillInput): void => {
  const pool = collectInfillPool(input.structures);
  if (pool.length === 0) return;
  const span =
    input.spec.places[0]?.span ?? input.spec.village?.buildings[0]?.span ?? DEFAULT_INFILL_SPAN;
  for (let i = 0; i < input.parcels.length; i += 1) fillSingleParcel(input, pool, span, i);
};

const buildFarmPlot = (parcel: WorldCompiledParcel): WorldCompiledFarmPlot | null => {
  if (parcel.parcelKind !== 'farmland_plot' && parcel.parcelKind !== 'rural_homestead') return null;
  const h = hash2d(parcel.center[0], parcel.center[1], 313);
  const crops = ['grain', 'greens', 'orchard'] as const;
  const cropKind = crops[Math.floor(h * 3) % 3]!;
  const facing = snapCardinalDeg(parcel.streetFacingDeg);
  const rad = (facing * Math.PI) / 180;
  const shift = parcel.parcelKind === 'rural_homestead' ? -parcel.depth * 0.24 : 0;
  const cx = Math.round(parcel.center[0] - Math.sin(rad) * shift);
  const cz = Math.round(parcel.center[1] - Math.cos(rad) * shift);
  const w = Math.max(6, Math.round(parcel.width - 4));
  const d = Math.max(
    6,
    Math.round(parcel.parcelKind === 'rural_homestead' ? parcel.depth * 0.42 : parcel.depth - 4),
  );
  return {
    id: `farm_${parcel.id}`,
    parcelId: parcel.id,
    center: [cx, cz],
    facingDeg: facing,
    size: [w, d],
    elevation: Math.round(parcel.elevation),
    cropKind,
  };
};

const segCollider = (
  id: string,
  kind: WorldBoxCollider['kind'],
  a: Xz,
  b: Xz,
  botY: number,
  topY: number,
  thickness: number,
): WorldBoxCollider => {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.max(0.5, Math.hypot(dx, dz));
  const yawDeg = ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;
  const halfH = Math.max(0.5, (topY - botY) * 0.5);
  return {
    id,
    kind,
    center: [(a[0] + b[0]) * 0.5, botY + halfH, (a[1] + b[1]) * 0.5],
    halfExtents: [thickness * 0.5, halfH, len * 0.5],
    yawDeg,
  };
};

const appendFortColliders = (fort: WorldCompiledFortification, out: WorldBoxCollider[]): void => {
  for (const ws of fort.wallSegments) {
    out.push(
      segCollider(`col_${ws.id}`, 'wall', ws.start, ws.end, ws.baseY, ws.topY, ws.thickness),
    );
  }
  for (const t of fort.towers) {
    const halfH = Math.max(1, (t.topY - t.baseY) * 0.5);
    out.push({
      id: `col_${t.id}`,
      kind: 'tower',
      center: [t.pos[0], t.baseY + halfH, t.pos[1]],
      halfExtents: [t.radius, halfH, t.radius],
      yawDeg: 0,
    });
  }
  for (const g of fort.gatehouses) {
    out.push({
      id: `col_${g.id}_lintel`,
      kind: 'gate_lintel',
      center: [g.pos[0], g.baseY + 8.0, g.pos[1]],
      halfExtents: [g.portalWidth * 0.5 + 1.0, 2.5, 2.2],
      yawDeg: g.facingDeg,
    });
  }
};

const buildLotColliders = (
  entries: readonly PlannedPlacementEntry[],
  walls: readonly WorldCompiledRetainingWall[],
  fort: WorldCompiledFortification | undefined,
): readonly WorldBoxCollider[] => {
  const out: WorldBoxCollider[] = [];
  for (const e of entries) {
    const p = e.placement;
    out.push({
      id: `col_place_${p.alias}`,
      kind: 'building',
      center: [p.position[0], p.padElevation + 4, p.position[2]],
      halfExtents: [p.footprint[0] * 0.5, 4, p.footprint[1] * 0.5],
      yawDeg: p.facingDeg,
    });
  }
  for (const w of walls) {
    out.push(
      segCollider(`col_${w.id}`, 'retaining_wall', w.start, w.end, w.bottomY, w.topY, w.thickness),
    );
  }
  if (fort) appendFortColliders(fort, out);
  return out;
};

/** Emits farmland plots and box colliders for placed settlement structures and infrastructure. */
export const compileSettlementLots = (
  regime: CivilRegime,
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[],
  retainingWalls: readonly WorldCompiledRetainingWall[],
  fort: WorldCompiledFortification | undefined,
): {
  readonly farmPlots: readonly WorldCompiledFarmPlot[];
  readonly colliders: readonly WorldBoxCollider[];
} => {
  const farmPlots: WorldCompiledFarmPlot[] = [];
  if (CIVIL_REGIME_PROFILES[regime].hasFarmland) {
    for (const parcel of parcels) {
      const farm = buildFarmPlot(parcel);
      if (farm) farmPlots.push(farm);
    }
  }
  return { farmPlots, colliders: buildLotColliders(entries, retainingWalls, fort) };
};
