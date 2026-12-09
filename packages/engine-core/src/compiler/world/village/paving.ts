import type { WorldCompiledLane } from '../contract';
import { distToPolyline2d } from '../landUse';
import {
  gridCellIndex,
  isWetCell,
  type PlannedVillage,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { gridWorldCoord } from '../noise';
import { sampleBoulevardGradeY, type BoulevardSection } from './boulevard/plan';
import { CIVIL_REGIME_PROFILES, URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';
import { buildingRoleProfile } from './roles';
import { bakeModernUrbanCurbBorders } from './urbanCurb';

export const STONE_SURFACE = surfaceIndexOf('stone');
export const COBBLE_SURFACE = surfaceIndexOf('cobble');
export const GRAVEL_SURFACE = surfaceIndexOf('gravel');
const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const CONCRETE_SURFACE = surfaceIndexOf('concrete');

const isUrbanSurface = (surface: number): boolean =>
  surface === ASPHALT_SURFACE ||
  surface === CONCRETE_SURFACE ||
  surface >= URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;

/**
 * The border laid against a paved surface: always the other stone, so a kerb or gutter reads as its
 * own course instead of dissolving into the street.
 */
export const borderSurfaceOf = (surface: number): number => {
  if (isUrbanSurface(surface)) return URBAN_ROAD_SURFACE_CODES.curbStone;
  if (surface === STONE_SURFACE) return COBBLE_SURFACE;
  if (surface === COBBLE_SURFACE) return STONE_SURFACE;
  return surface === GRAVEL_SURFACE ? surfaceIndexOf('dirt') : GRAVEL_SURFACE;
};

/** What the square itself is paved with. */
export const plazaSurface = (village: PlannedVillage): number => {
  if (village.regime === 'modern_urban') return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  return village.regime === 'rural' ? GRAVEL_SURFACE : STONE_SURFACE;
};

/** Yards that live off a worn path rather than a paved approach. */
const PATH_YARDS: ReadonlySet<string> = new Set(['cottage', 'farm']);

/** What a street, or the path from one door, is paved with. */
export const laneSurfaceOf = (
  village: Pick<PlannedVillage, 'regime' | 'entries'>,
  lane: Pick<WorldCompiledLane, 'rank' | 'targetAlias'>,
): number => {
  const prof = CIVIL_REGIME_PROFILES[village.regime];
  if (lane.targetAlias === undefined) {
    return surfaceIndexOf(lane.rank === 'avenue' ? prof.avenueSurface : prof.streetSurface);
  }
  if (village.regime === 'modern_urban') return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  const entry = village.entries.find((e) => e.placement.alias === lane.targetAlias);
  return PATH_YARDS.has(buildingRoleProfile(entry?.placement.role).yard)
    ? GRAVEL_SURFACE
    : STONE_SURFACE;
};

/** Share of the plaza radius laid as one patterned floor, inside its kerb ring. */
export const PLAZA_CORE = 0.86;
/** Cobbles worn around the centerpiece, and the eight courses that drain the square outward. */
const CENTER_APRON_M = 2.3;
const DRAIN_HALF_M = 0.55;

/** True where a paved square changes course: around its centerpiece and along its drains. */
export const isPlazaCobble = (village: PlannedVillage, dx: number, dz: number): boolean => {
  const dist = Math.hypot(dx, dz);
  if (village.center === 'none' || village.regime === 'modern_urban') return false;
  if (dist <= CENTER_APRON_M) return true;
  const turn = Math.atan2(dx, dz) - (village.mainAxisDeg * Math.PI) / 180;
  const eighth = Math.PI / 4;
  const off = turn - Math.round(turn / eighth) * eighth;
  return Math.abs(Math.sin(off)) * dist <= DRAIN_HALF_M;
};

const ROADWAY_MASK = 0.85;

/** Remembers what is already paved, so village paving laid up to a through road stops at its edge. */
export const keepRoadway = (
  env: VillageTerrainEnv,
): { readonly restore: (lock?: Uint8Array) => void } => {
  const [mask, surface] = [env.roadMask.slice(), env.roadSurface.slice()];
  return {
    restore: (lock) => {
      for (let i = 0; i < mask.length; i += 1) {
        if (mask[i]! < ROADWAY_MASK || (lock && !lock[i])) continue;
        env.roadSurface[i] = surface[i]!;
        if (lock) env.roadMask[i] = mask[i]!;
      }
    },
  };
};

const repaveLane = (
  lane: WorldCompiledLane,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const reach = Math.ceil(lane.width * 0.5);
  for (const [px, , pz] of lane.points) {
    for (let dz = -reach; dz <= reach; dz += env.cellSize) {
      for (let dx = -reach; dx <= reach; dx += env.cellSize) {
        const idx = gridCellIndex(env, px + dx, pz + dz);
        if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
        if (distToPolyline2d(px + dx, pz + dz, lane.points) > lane.width * 0.5) continue;
        env.roadSurface[idx] = surface;
      }
    }
  }
};

/** Lays the square's pattern over every street and road that crosses it. */
export const repavePlaza = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  if (village.center === 'none') return;
  const [cx, cz] = village.plazaCenter;
  const reach = Math.floor(village.plazaRadius * PLAZA_CORE);
  const surface = plazaSurface(village);
  for (let dz = -reach; dz <= reach; dz += env.cellSize) {
    for (let dx = -reach; dx <= reach; dx += env.cellSize) {
      const idx = gridCellIndex(env, cx + dx, cz + dz);
      if (Math.hypot(dx, dz) > reach || buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] = isPlazaCobble(village, dx, dz) ? borderSurfaceOf(surface) : surface;
    }
  }
};

export interface UrbanIntersection {
  readonly node: StreetNode;
  readonly boxHalf: number;
  readonly branches: readonly { readonly edge: StreetEdge; readonly dir: Xz }[];
}

const edgeOutgoingDir = (edge: StreetEdge, fromStart: boolean): Xz | null => {
  const pts = edge.points;
  if (pts.length < 2) return null;
  const a = fromStart ? pts[0]! : pts[pts.length - 1]!;
  const b = fromStart ? pts[1]! : pts[pts.length - 2]!;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return len > 1e-4 ? [(b[0] - a[0]) / len, (b[1] - a[1]) / len] : null;
};

export const collectUrbanIntersections = (
  village: PlannedVillage,
): readonly UrbanIntersection[] => {
  const byNode = new Map<string, { edge: StreetEdge; dir: Xz }[]>();
  for (const edge of village.streetGraph.edges) {
    const startDir = edgeOutgoingDir(edge, true);
    if (startDir) {
      const list = byNode.get(edge.fromId) ?? [];
      list.push({ edge, dir: startDir });
      byNode.set(edge.fromId, list);
    }
    const endDir = edgeOutgoingDir(edge, false);
    if (endDir) {
      const list = byNode.get(edge.toId) ?? [];
      list.push({ edge, dir: endDir });
      byNode.set(edge.toId, list);
    }
  }
  const out: UrbanIntersection[] = [];
  for (const node of village.streetGraph.nodes) {
    const branches = byNode.get(node.id) ?? [];
    if (branches.length < 2) continue;
    const isCorner =
      branches.length === 2 &&
      Math.abs(
        branches[0]!.dir[0] * branches[1]!.dir[0] + branches[0]!.dir[1] * branches[1]!.dir[1],
      ) < 0.85;
    if (branches.length < 3 && !isCorner && node.kind !== 'plaza') continue;
    const maxW = Math.max(...branches.map((b) => b.edge.width));
    out.push({ node, boxHalf: maxW * 0.5 + 0.5, branches });
  }
  return out;
};

const isNearIntersection = (
  wx: number,
  wz: number,
  intersections: readonly UrbanIntersection[],
): boolean =>
  intersections.some(
    (ix) => Math.hypot(wx - ix.node.pos[0], wz - ix.node.pos[1]) <= ix.boxHalf + 2.6,
  );

const stampUrbanLaneCenter = (
  lane: WorldCompiledLane,
  intersections: readonly UrbanIntersection[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  let arcLen = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const dashedCode =
      Math.abs(b[0] - a[0]) > Math.abs(b[2] - a[2])
        ? URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX
        : URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;
    const steps = Math.max(1, Math.ceil(segLen / 0.5));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const [wx, wz] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
      const dist = arcLen + segLen * t;
      if (isNearIntersection(wx, wz, intersections)) continue;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] =
        Math.floor(dist) % 14 === 7 ? URBAN_ROAD_SURFACE_CODES.manholeCover : dashedCode;
    }
    arcLen += segLen;
  }
};

const stampCrosswalkBranch = (
  ix: UrbanIntersection,
  edge: StreetEdge,
  dir: Xz,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const [ux, uz] = dir;
  const [px, pz] = [-uz, ux];
  const crosswalkCode =
    Math.abs(ux) > Math.abs(uz)
      ? URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX
      : URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
  const halfW = Math.max(1.2, edge.width * 0.5 - 0.35);
  for (let along = ix.boxHalf; along <= ix.boxHalf + 2.2; along += 0.5) {
    for (let across = -halfW; across <= halfW; across += 0.5) {
      const wx = ix.node.pos[0] + ux * along + px * across;
      const wz = ix.node.pos[1] + uz * along + pz * across;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] = crosswalkCode;
    }
  }
};

const stampUrbanCrosswalks = (
  intersections: readonly UrbanIntersection[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  for (const ix of intersections) {
    for (const { edge, dir } of ix.branches) {
      stampCrosswalkBranch(ix, edge, dir, env, buildingsMask);
    }
  }
};

/** Stamps dashed lane markings, manholes, and intersection crosswalks for `modern_urban` streets. */
export const stampModernUrbanRoadMarkings = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  if (village.regime !== 'modern_urban') return;
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const intersections = collectUrbanIntersections(village);
  for (const lane of streets) stampUrbanLaneCenter(lane, intersections, env, buildingsMask);
  stampUrbanCrosswalks(intersections, env, buildingsMask);
};

/**
 * Door paths stop at the street's edge and side streets at the avenue's, whatever was laid last.
 */
export const repaveStreetOrder = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const order = [...streets].sort(
    (a, b) => Number(a.rank === 'avenue') - Number(b.rank === 'avenue'),
  );
  for (const lane of order) repaveLane(lane, laneSurfaceOf(village, lane), env, buildingsMask);
  stampModernUrbanRoadMarkings(village, lanes, env, buildingsMask);
};

const END_CAP_BLEND_M = 2;

const gradeAndStampBoulevardCell = (
  section: BoulevardSection,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  idx: number,
  station: number,
  absLat: number,
): void => {
  if (buildingsMask[idx] || isWetCell(env, idx) || env.lockedPads[idx]) return;
  const curbOffset = section.sidewalks[0].curbOffset;
  const outerOffset = section.sidewalks[0].outerOffset;
  const curbH = section.sidewalks[0].curbHeightM;
  const clampedS = Math.max(0, Math.min(section.length, station));
  const roadY = sampleBoulevardGradeY(section.gradeProfile, clampedS);
  const inLength = station >= 0 && station <= section.length;
  if (inLength && absLat <= curbOffset) {
    env.heights[idx] = roadY;
    env.lockedPads[idx] = 1;
  } else if (inLength && absLat <= outerOffset) {
    env.heights[idx] = roadY + curbH;
    env.lockedPads[idx] = 1;
  } else {
    const tLat = Math.min(1, Math.max(0, (absLat - outerOffset) / 4));
    const endDist = station < 0 ? -station : station > section.length ? station - section.length : 0;
    const tLon = Math.min(1, Math.max(0, endDist / END_CAP_BLEND_M));
    const t = Math.max(tLat, tLon);
    const targetY = roadY + (absLat > curbOffset ? curbH : 0);
    env.heights[idx] = targetY + (env.heights[idx]! - targetY) * t;
  }
  if (!inLength) return;
  if (absLat < section.median.halfWidth) {
    const isEdge =
      section.median.halfWidth - absLat <= Math.min(0.65, section.median.halfWidth * 0.4);
    env.roadMask[idx] = 0.96;
    env.roadSurface[idx] =
      isEdge || section.median.kind === 'guardrail'
        ? URBAN_ROAD_SURFACE_CODES.medianCurb
        : URBAN_ROAD_SURFACE_CODES.medianPlanted;
  } else if (absLat <= curbOffset) {
    env.roadMask[idx] = 0.95;
    env.roadSurface[idx] = ASPHALT_SURFACE;
  }
};

const stampBoulevardCorridor = (
  sec: BoulevardSection,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const pad = sec.sidewalks[0].outerOffset + 4;
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  const clampG = (v: number, fn: (n: number) => number): number =>
    Math.max(0, Math.min(maxG, fn((v + half) / env.cellSize)));
  const minX = clampG(Math.min(sec.from[0], sec.to[0]) - pad, Math.floor);
  const maxX = clampG(Math.max(sec.from[0], sec.to[0]) + pad, Math.ceil);
  const minZ = clampG(Math.min(sec.from[1], sec.to[1]) - pad, Math.floor);
  const maxZ = clampG(Math.max(sec.from[1], sec.to[1]) + pad, Math.ceil);
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const [dx, dz] = [wx - sec.from[0], wz - sec.from[1]];
      const station = dx * sec.axis[0] + dz * sec.axis[1];
      const absLat = Math.abs(dx * sec.right[0] + dz * sec.right[1]);
      if (station < -2 || station > sec.length + 2 || absLat > pad) continue;
      gradeAndStampBoulevardCell(sec, env, buildingsMask, row + gx, station, absLat);
    }
  }
};

const stampBoulevardLine = (
  section: BoulevardSection,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  lateral: number,
  surface: number,
): void => {
  const steps = Math.max(1, Math.ceil(section.length / 0.5));
  for (let i = 0; i <= steps; i += 1) {
    const s = (section.length * i) / steps;
    if (section.crossings.some((c) => Math.abs(s - c.station) <= c.zebraWidth * 0.5 + 0.6))
      continue;
    const wx = section.from[0] + section.axis[0] * s + section.right[0] * lateral;
    const wz = section.from[1] + section.axis[1] * s + section.right[1] * lateral;
    const idx = gridCellIndex(env, wx, wz);
    if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
    env.roadMask[idx] = 0.97;
    env.roadSurface[idx] = surface;
  }
};

const stampBoulevardBand = (
  sec: BoulevardSection,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  range: readonly [number, number, number, number],
  skipMedian: boolean,
  surface: number,
): void => {
  const [s0, s1, l0, l1] = range;
  const medianHalf = sec.median.halfWidth;
  for (let s = s0; s <= s1 + 1e-6; s += 0.5) {
    for (let lat = l0; lat <= l1 + 1e-6; lat += 0.5) {
      if (skipMedian && Math.abs(lat) < medianHalf) continue;
      const wx = sec.from[0] + sec.axis[0] * s + sec.right[0] * lat;
      const wz = sec.from[1] + sec.axis[1] * s + sec.right[1] * lat;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadMask[idx] = 0.98;
      env.roadSurface[idx] = surface;
    }
  }
};

const stampBoulevardCrossings = (
  sec: BoulevardSection,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const medH = sec.median.halfWidth;
  const curb = sec.sidewalks[0].curbOffset;
  const zebraCode =
    Math.abs(sec.axis[0]) > Math.abs(sec.axis[1])
      ? URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX
      : URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
  for (const c of sec.crossings) {
    const zH = c.zebraWidth * 0.5;
    stampBoulevardBand(
      sec,
      env,
      buildingsMask,
      [c.station - zH, c.station + zH, -curb + 0.25, curb - 0.25],
      true,
      zebraCode,
    );
    for (const sb of c.stopBars) {
      const [lo, hi] = sb.side === 'right' ? [medH + 0.2, curb - 0.2] : [-curb + 0.2, -medH - 0.2];
      stampBoulevardBand(
        sec,
        env,
        buildingsMask,
        [sb.station - 0.35, sb.station + 0.35, lo, hi],
        false,
        URBAN_ROAD_SURFACE_CODES.stopBar,
      );
    }
  }
};

/** Grades and stamps a `BoulevardSection` (carriageways, median, curbs, sidewalks, markings, crossings). */
export const stampBoulevardPaving = (
  section: BoulevardSection,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const protectedMask = new Uint8Array(buildingsMask.length);
  for (let i = 0; i < protectedMask.length; i += 1) {
    if (buildingsMask[i] || env.lockedPads[i]) protectedMask[i] = 1;
  }
  stampBoulevardCorridor(section, env, protectedMask);
  const curbOffset = section.sidewalks[0].curbOffset;
  const boulevardLane: WorldCompiledLane = {
    id: `boulevard:${section.name}`,
    rank: 'avenue',
    width: curbOffset * 2,
    sidewalkWidthM: section.sidewalkWidth,
    curbHeightM: section.sidewalks[0].curbHeightM,
    points: section.gradeProfile.map((g) => [
      section.from[0] + section.axis[0] * g.station,
      g.y,
      section.from[1] + section.axis[1] * g.station,
    ]),
  };
  bakeModernUrbanCurbBorders(boulevardLane, env, protectedMask);
  for (const pit of section.treePits) {
    const idx = gridCellIndex(env, pit.position[0], pit.position[2]);
    if (!protectedMask[idx] && !isWetCell(env, idx)) {
      env.roadMask[idx] = Math.max(env.roadMask[idx]!, 0.82);
      env.roadSurface[idx] = URBAN_ROAD_SURFACE_CODES.treeGrate;
    }
  }
  const dashedCode =
    Math.abs(section.axis[0]) > Math.abs(section.axis[1])
      ? URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX
      : URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;
  const halfLanes = section.laneCount / 2;
  const medianHalf = section.median.halfWidth;
  stampBoulevardLine(
    section,
    env,
    protectedMask,
    medianHalf + 0.4,
    URBAN_ROAD_SURFACE_CODES.laneSolid,
  );
  stampBoulevardLine(
    section,
    env,
    protectedMask,
    -(medianHalf + 0.4),
    URBAN_ROAD_SURFACE_CODES.laneSolid,
  );
  for (let k = 1; k < halfLanes; k += 1) {
    const lat = medianHalf + k * section.laneWidth;
    stampBoulevardLine(section, env, protectedMask, lat, dashedCode);
    stampBoulevardLine(section, env, protectedMask, -lat, dashedCode);
  }
  stampBoulevardCrossings(section, env, protectedMask);
};
