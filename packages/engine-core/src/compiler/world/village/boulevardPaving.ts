import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldCompiledLane } from '../contract';
import { gridWorldCoord } from '../noise';
import { sampleBoulevardGradeY } from './boulevard/frame';
import type { BoulevardSection } from './boulevard/plan';
import { gridCellIndex, isWetCell, type VillageTerrainEnv, type Xz } from './contract';
import { ASPHALT_SURFACE } from './paving';
import { URBAN_ROAD_SURFACE_CODES } from './regime';
import { markStreetTreeGrateCell } from './streetTreeSite';
import { bakeModernUrbanCurbBorders } from './urbanCurb';

const END_CAP_BLEND_M = 2;

/** The locked height inside the carriageway or sidewalk band, or null outside both. */
const lockedBoulevardY = (
  section: BoulevardSection,
  absLat: number,
  roadY: number,
): number | null => {
  const { curbOffset, outerOffset, curbHeightM } = section.sidewalks[0];
  if (absLat <= curbOffset) return roadY;
  if (absLat <= outerOffset) return roadY + curbHeightM;
  return null;
};

/** Blends terrain outside the locked cross-section toward the boulevard grade. */
const blendBoulevardShoulder = (
  section: BoulevardSection,
  env: VillageTerrainEnv,
  idx: number,
  station: number,
  absLat: number,
  roadY: number,
): void => {
  const { curbOffset, outerOffset, curbHeightM } = section.sidewalks[0];
  const tLat = clamp01((absLat - outerOffset) / 4);
  const endDist = Math.max(0, -station, station - section.length);
  const tLon = clamp01(endDist / END_CAP_BLEND_M);
  const t = Math.max(tLat, tLon);
  const targetY = roadY + (absLat > curbOffset ? curbHeightM : 0);
  env.heights[idx] = targetY + (env.heights[idx]! - targetY) * t;
};

/** Grades one cell; returns whether its station lies within the section length. */
const gradeBoulevardCell = (
  section: BoulevardSection,
  env: VillageTerrainEnv,
  idx: number,
  station: number,
  absLat: number,
): boolean => {
  const clampedS = Math.max(0, Math.min(section.length, station));
  const roadY = sampleBoulevardGradeY(section.gradeProfile, clampedS);
  const inLength = station >= 0 && station <= section.length;
  const lockedY = inLength ? lockedBoulevardY(section, absLat, roadY) : null;
  if (lockedY === null) {
    blendBoulevardShoulder(section, env, idx, station, absLat, roadY);
  } else {
    env.heights[idx] = lockedY;
    env.lockedPads[idx] = 1;
  }
  return inLength;
};

const medianSurfaceOf = (section: BoulevardSection, absLat: number): number => {
  const halfWidth = section.median.halfWidth;
  const isEdge = halfWidth - absLat <= Math.min(0.65, halfWidth * 0.4);
  return isEdge || section.median.kind === 'guardrail'
    ? URBAN_ROAD_SURFACE_CODES.medianCurb
    : URBAN_ROAD_SURFACE_CODES.medianPlanted;
};

/** Stamps the median or carriageway surface for a cell within the section length. */
const stampBoulevardCellSurface = (
  section: BoulevardSection,
  env: VillageTerrainEnv,
  idx: number,
  absLat: number,
): void => {
  if (absLat < section.median.halfWidth) {
    env.roadMask[idx] = 0.96;
    env.roadSurface[idx] = medianSurfaceOf(section, absLat);
  } else if (absLat <= section.sidewalks[0].curbOffset) {
    env.roadMask[idx] = 0.95;
    env.roadSurface[idx] = ASPHALT_SURFACE;
  }
};

const gradeAndStampBoulevardCell = (
  section: BoulevardSection,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  idx: number,
  station: number,
  absLat: number,
): void => {
  if (buildingsMask[idx] || isWetCell(env, idx) || env.lockedPads[idx]) return;
  if (gradeBoulevardCell(section, env, idx, station, absLat)) {
    stampBoulevardCellSurface(section, env, idx, absLat);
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
    const at: Xz = [pit.position[0], pit.position[2]];
    const idx = gridCellIndex(env, ...at);
    if (protectedMask[idx] || isWetCell(env, idx)) continue;
    markStreetTreeGrateCell(env, at);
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
