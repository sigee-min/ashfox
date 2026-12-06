import type { WorldSettlementPalette } from '../../../project/world/contract';
import type {
  CivilRegime,
  WorldBoxCollider,
  WorldCompiledFarmPlot,
  WorldCompiledFortification,
  WorldCompiledParcel,
  WorldCompiledRetainingWall,
  WorldCompiledSynthBuilding,
  WorldSynthArchetype,
} from '../contract';
import { placementsOverlap } from '../footprint';
import {
  distToSegment2d,
  hash2d,
  measureSiteTerrain,
  sampleBaseHeight,
  type PlannedPlacementEntry,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { ARCHITECTURAL_PALETTES, DISTRICT_ZONING_PROFILES } from './profiles';
import { CIVIL_REGIME_PROFILES } from './regime';

/** Authored road/bridge clearance segment to keep synthetic infill lots off roadways. */
export interface RoadCorridorSeg {
  readonly a: Xz;
  readonly b: Xz;
  readonly halfClear: number;
}

const isClearOfFortAndRoads = (
  cx: number,
  cz: number,
  footprint: readonly [number, number],
  fort: WorldCompiledFortification | undefined,
  corridors: readonly RoadCorridorSeg[],
): boolean => {
  const rad = Math.max(footprint[0], footprint[1]) * 0.5 + 1.5;
  for (const c of corridors) {
    if (distToSegment2d([cx, cz], c.a, c.b) < c.halfClear + rad) return false;
  }
  if (!fort) return true;
  for (const t of fort.towers) {
    if (Math.hypot(cx - t.pos[0], cz - t.pos[1]) < t.radius + rad) return false;
  }
  for (const w of fort.wallSegments) {
    if (distToSegment2d([cx, cz], w.start, w.end) < w.thickness * 0.5 + rad) return false;
  }
  for (const g of fort.gatehouses) {
    if (Math.hypot(cx - g.pos[0], cz - g.pos[1]) < g.portalWidth * 0.5 + rad) return false;
  }
  return true;
};

const isClearOfStructures = (
  cx: number,
  cz: number,
  facingDeg: number,
  footprint: readonly [number, number],
  entries: readonly PlannedPlacementEntry[],
  fort: WorldCompiledFortification | undefined,
  corridors: readonly RoadCorridorSeg[],
): boolean => {
  const box = { position: [cx, 0, cz] as const, facingDeg, footprint };
  if (
    entries.some(
      (e) =>
        placementsOverlap(box, {
          ...e.placement,
          footprint: [e.placement.footprint[0] + 3.4, e.placement.footprint[1] + 3.4],
        }) ||
        Math.hypot(cx - e.doorThreshold[0], cz - e.doorThreshold[1]) <
          Math.max(footprint[0], footprint[1]) * 0.5 + 2.4,
    )
  ) {
    return false;
  }
  return isClearOfFortAndRoads(cx, cz, footprint, fort, corridors);
};

const pickArchetype = (
  parcel: WorldCompiledParcel,
  preferred: WorldSynthArchetype,
  h: number,
  regime: CivilRegime,
): WorldSynthArchetype => {
  if (regime === 'modern_urban') {
    const isCore =
      parcel.districtRole === 'civic_plaza' ||
      parcel.districtRole === 'citadel_acropolis' ||
      (parcel.districtRole === 'market_ward' && h > 0.4);
    return isCore ? 'modern_tower' : 'flat_podium';
  }
  if (parcel.parcelKind === 'urban_row') {
    return h < 0.55 ? 'rowhouse_gable' : 'rowhouse_hip';
  }
  return preferred;
};

const resolveModernFloors = (parcel: WorldCompiledParcel, h: number, maxFloors: number): number => {
  const isCore =
    parcel.districtRole === 'civic_plaza' || parcel.districtRole === 'citadel_acropolis';
  const base = isCore
    ? 8 + Math.floor(h * 8)
    : parcel.districtRole === 'market_ward'
      ? 5 + Math.floor(h * 5)
      : 3 + Math.floor(h * 4);
  return Math.max(3, Math.min(maxFloors, Math.max(parcel.tierHint, base)));
};

const pickBuildingDimensions = (
  parcel: WorldCompiledParcel,
  setbackM: number,
  partyGap: number,
): { readonly w: number; readonly d: number; readonly cx: number; readonly cz: number } => {
  const isRural = parcel.parcelKind === 'rural_homestead' || parcel.parcelKind === 'farmland_plot';
  const w = isRural
    ? Math.min(10.5, Math.max(7.0, parcel.width * 0.42))
    : Math.max(5.5, parcel.width - partyGap);
  const d = isRural
    ? Math.min(9.5, Math.max(6.5, parcel.depth * 0.36))
    : Math.min(11.5, Math.max(6.5, parcel.depth - 1.5));
  const rad = (parcel.streetFacingDeg * Math.PI) / 180;
  const shiftBack = isRural ? -parcel.depth * 0.12 : parcel.depth * 0.5 - d * 0.5 - setbackM;
  return {
    w,
    d,
    cx: Math.round((parcel.center[0] + Math.sin(rad) * shiftBack) * 50) / 50,
    cz: Math.round((parcel.center[1] + Math.cos(rad) * shiftBack) * 50) / 50,
  };
};

const resolveSynthStyle = (
  parcel: WorldCompiledParcel,
  pal: (typeof ARCHITECTURAL_PALETTES)[WorldSettlementPalette],
  regime: CivilRegime,
  floors: number,
  h: number,
) => {
  const prof = DISTRICT_ZONING_PROFILES[parcel.districtRole];
  const regimeProf = CIVIL_REGIME_PROFILES[regime];
  const archetype = pickArchetype(parcel, prof.preferredArchetype, h, regime);
  const isCivic = archetype === 'civic_keep' || archetype === 'modern_tower';
  const isFlat = regimeProf.roofStyle === 'flat_parapet';
  return {
    archetype,
    wallTint: isCivic
      ? pal.civicWallTint
      : pal.wallTints[Math.floor(h * 97) % pal.wallTints.length]!,
    roofTint: isCivic
      ? pal.civicRoofTint
      : pal.roofTints[Math.floor(h * 53) % pal.roofTints.length]!,
    roofPitch: isFlat ? 0 : pal.roofPitch,
    jettyDepth: isFlat || floors < 2 ? 0 : pal.jettyDepth,
    hasDormer: !isFlat && floors >= 2 && h > 0.35,
    hasChimney: !isFlat && h > 0.25 && pal.roofPitch > 0.2,
    hasAwning: !isFlat && prof.hasAwning && h < 0.72,
    hasGableStep: !isFlat && archetype === 'rowhouse_gable' && h < pal.gableStepChance,
  };
};

const buildSynthBuilding = (
  parcel: WorldCompiledParcel,
  paletteId: WorldSettlementPalette,
  regime: CivilRegime,
  env: VillageTerrainEnv,
  entries: readonly PlannedPlacementEntry[],
  fort: WorldCompiledFortification | undefined,
  corridors: readonly RoadCorridorSeg[],
): WorldCompiledSynthBuilding | null => {
  if (parcel.occupiedBy || parcel.parcelKind === 'courtyard') return null;
  const h = hash2d(parcel.center[0], parcel.center[1], 103);
  if (parcel.parcelKind === 'farmland_plot' && h > 0.25) return null;
  const prof = DISTRICT_ZONING_PROFILES[parcel.districtRole];
  const pal = ARCHITECTURAL_PALETTES[paletteId];
  const regimeProf = CIVIL_REGIME_PROFILES[regime];
  const { w, d, cx, cz } = pickBuildingDimensions(parcel, prof.setbackM, prof.partyGap);
  if (!isClearOfStructures(cx, cz, parcel.streetFacingDeg, [w, d], entries, fort, corridors))
    return null;
  const site = measureSiteTerrain(env, cx, cz, parcel.streetFacingDeg, [w, d]);
  if (site.wet || site.outOfBounds) return null;
  const floors =
    regime === 'modern_urban'
      ? resolveModernFloors(parcel, h, regimeProf.maxFloors)
      : Math.max(
          prof.minFloors,
          Math.min(Math.min(prof.maxFloors, regimeProf.maxFloors), parcel.tierHint),
        );
  const baseY = parcel.elevation;
  const minCornerH = Math.round(sampleBaseHeight(env, cx, cz));
  return {
    id: `synth_${parcel.id}`,
    parcelId: parcel.id,
    districtRole: parcel.districtRole,
    position: [cx, baseY, cz],
    facingDeg: parcel.streetFacingDeg,
    footprint: [Math.round(w * 10) / 10, Math.round(d * 10) / 10],
    heightM: Math.round(floors * pal.floorHeightM * 10) / 10,
    floors,
    baseY,
    bottomY: Math.min(baseY - 1.5, minCornerH - 1.0),
    ...resolveSynthStyle(parcel, pal, regime, floors, h),
  };
};

const buildFarmPlot = (parcel: WorldCompiledParcel): WorldCompiledFarmPlot | null => {
  if (parcel.parcelKind !== 'farmland_plot' && parcel.parcelKind !== 'rural_homestead') return null;
  const h = hash2d(parcel.center[0], parcel.center[1], 313);
  const crops = ['grain', 'greens', 'orchard'] as const;
  const cropKind = crops[Math.floor(h * 3) % 3]!;
  const rad = (parcel.streetFacingDeg * Math.PI) / 180;
  const shift = parcel.parcelKind === 'rural_homestead' ? -parcel.depth * 0.24 : 0;
  const cx = Math.round((parcel.center[0] - Math.sin(rad) * shift) * 2) / 2;
  const cz = Math.round((parcel.center[1] - Math.cos(rad) * shift) * 2) / 2;
  const w = Math.max(6, Math.round((parcel.width - 4) * 10) / 10);
  const d = Math.max(
    6,
    Math.round(
      (parcel.parcelKind === 'rural_homestead' ? parcel.depth * 0.42 : parcel.depth - 4) * 10,
    ) / 10,
  );
  return {
    id: `farm_${parcel.id}`,
    parcelId: parcel.id,
    center: [cx, cz],
    facingDeg: parcel.streetFacingDeg,
    size: [w, d],
    elevation: parcel.elevation,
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

const canMergeRowhouse = (
  a: WorldCompiledSynthBuilding,
  b: WorldCompiledSynthBuilding,
): boolean => {
  if (Math.abs(a.baseY - b.baseY) > 0.25 || Math.abs(a.heightM - b.heightM) > 1.2) return false;
  if (Math.abs(a.facingDeg - b.facingDeg) > 4 || Math.abs(a.footprint[1] - b.footprint[1]) > 1.0)
    return false;
  const dist = Math.hypot(b.position[0] - a.position[0], b.position[2] - a.position[2]);
  return dist <= (a.footprint[0] + b.footprint[0]) * 0.5 + 0.6;
};

const mergeBuildingColliders = (
  buildings: readonly WorldCompiledSynthBuilding[],
): WorldBoxCollider[] => {
  const sorted = [...buildings].sort((a, b) => a.parcelId.localeCompare(b.parcelId));
  const out: WorldBoxCollider[] = [];
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i]!;
    let end = start;
    let totalW = start.footprint[0];
    let j = i + 1;
    while (j < sorted.length && canMergeRowhouse(end, sorted[j]!)) {
      end = sorted[j]!;
      totalW += end.footprint[0];
      j += 1;
    }
    const maxH = Math.max(start.heightM, end.heightM);
    out.push({
      id: j - i > 1 ? `col_row_${start.id}` : `col_${start.id}`,
      kind: 'building',
      center: [
        (start.position[0] + end.position[0]) * 0.5,
        start.baseY + maxH * 0.5,
        (start.position[2] + end.position[2]) * 0.5,
      ],
      halfExtents: [totalW * 0.5, maxH * 0.5, Math.max(start.footprint[1], end.footprint[1]) * 0.5],
      yawDeg: start.facingDeg,
    });
    i = j;
  }
  return out;
};

const buildGreedyBoxColliders = (
  entries: readonly PlannedPlacementEntry[],
  synth: readonly WorldCompiledSynthBuilding[],
  walls: readonly WorldCompiledRetainingWall[],
  fort: WorldCompiledFortification | undefined,
): readonly WorldBoxCollider[] => {
  const out: WorldBoxCollider[] = mergeBuildingColliders(synth);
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
  if (!fort) return out;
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
  return out;
};

/** Synthesizes procedural 1-16F lot-fitted buildings, farmland plots, and greedy Box colliders. */
export const synthesizeSettlementLots = (
  env: VillageTerrainEnv,
  palette: WorldSettlementPalette,
  regime: CivilRegime,
  infill: boolean,
  parcels: readonly WorldCompiledParcel[],
  entries: readonly PlannedPlacementEntry[],
  retainingWalls: readonly WorldCompiledRetainingWall[],
  fort: WorldCompiledFortification | undefined,
  corridors: readonly RoadCorridorSeg[] = [],
): {
  readonly synthBuildings: readonly WorldCompiledSynthBuilding[];
  readonly farmPlots: readonly WorldCompiledFarmPlot[];
  readonly colliders: readonly WorldBoxCollider[];
} => {
  const synthBuildings: WorldCompiledSynthBuilding[] = [];
  const farmPlots: WorldCompiledFarmPlot[] = [];
  const allowFarms = CIVIL_REGIME_PROFILES[regime].hasFarmland;
  for (const parcel of parcels) {
    if (allowFarms) {
      const farm = buildFarmPlot(parcel);
      if (farm) farmPlots.push(farm);
    }
    if (!infill) continue;
    const b = buildSynthBuilding(parcel, palette, regime, env, entries, fort, corridors);
    if (b) synthBuildings.push(b);
  }
  const colliders = buildGreedyBoxColliders(entries, synthBuildings, retainingWalls, fort);
  return { synthBuildings, farmPlots, colliders };
};
