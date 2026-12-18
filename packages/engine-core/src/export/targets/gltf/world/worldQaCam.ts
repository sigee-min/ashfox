import { clamp01, round2 } from '@ashfox/internal-contracts';
import type {
  WorldCameraSpawn,
  WorldHeightfield,
  WorldProduct,
} from '../../../../compiler/world/contract';
import type { WorldTerrainEdge } from '../../../../project/world/contract';
import { columnGridIndex } from './worldColumns';
import { computeWorldPlayableBounds, sampleSurfaceAndStructureAt } from './worldQaBounds';

export { computeWorldPlayableBounds };

interface WorldCameraOptions {
  readonly azimuth?: number;
  readonly elevation?: number;
  readonly zoom?: number;
  readonly transparent?: boolean;
}

interface WorldCameraFraming {
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
}

type CameraFramingStrategy = (
  product: WorldProduct,
  camera?: WorldCameraOptions,
) => WorldCameraFraming;

const clampElevationDeg = (deg: number): number => Math.max(-85, Math.min(85, deg));

const localReliefAt = (hf: WorldHeightfield, wx: number, wz: number): number => {
  let [minH, maxH] = [Infinity, -Infinity];
  for (const [ox, oz] of [
    [-12, 0],
    [12, 0],
    [0, -12],
    [0, 12],
    [0, 0],
  ] as const) {
    const h = hf.heights[columnGridIndex(hf, wx + ox, wz + oz)]!;
    minH = Math.min(minH, h);
    maxH = Math.max(maxH, h);
  }
  return maxH - minH;
};

const pickHighestReliefRiverBend = (
  product: WorldProduct,
): readonly [number, number, number] | null => {
  const hf = product.heightfield;
  const bound = hf.size * 0.42;
  let bestPt: readonly [number, number, number] | null = null;
  let bestScore = -Infinity;
  for (const r of product.rivers) {
    for (let i = 1; i < r.points.length - 1; i += 1) {
      const [a, b, c] = [r.points[i - 1]!, r.points[i]!, r.points[i + 1]!];
      if (Math.abs(b[0]) > bound || Math.abs(b[2]) > bound) continue;
      const [ux, uz] = [b[0] - a[0], b[2] - a[2]];
      const [vx, vz] = [c[0] - b[0], c[2] - b[2]];
      const [lu, lv] = [Math.hypot(ux, uz) || 1, Math.hypot(vx, vz) || 1];
      const bend = 1 - clamp01(((ux * vx + uz * vz) / (lu * lv) + 1) * 0.5);
      const score = localReliefAt(hf, b[0], b[2]) + bend * 12;
      if (score > bestScore) {
        bestScore = score;
        bestPt = [b[0], Math.max(b[1], hf.seaLevel) + 3.5, b[2]];
      }
    }
  }
  return bestPt;
};

const pickFallbackReliefTarget = (product: WorldProduct): readonly [number, number, number] => {
  const hf = product.heightfield;
  const bound = hf.size * 0.35;
  const step = Math.max(8, Math.round(hf.size / 16));
  let [bestX, bestZ, bestScore] = [0, 0, -Infinity];
  for (let z = -bound; z <= bound; z += step) {
    for (let x = -bound; x <= bound; x += step) {
      const h = hf.heights[columnGridIndex(hf, x, z)]!;
      const score = localReliefAt(hf, x, z) + Math.max(0, h - hf.seaLevel) * 0.35;
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
        bestZ = z;
      }
    }
  }
  const groundY = hf.heights[columnGridIndex(hf, bestX, bestZ)]!;
  return [bestX, Math.max(groundY, hf.seaLevel) + 3.5, bestZ];
};

const selectHeroFocalTarget = (product: WorldProduct): readonly [number, number, number] => {
  const hf = product.heightfield;
  const vistaSettle = product.settlements.find((s) => s.village?.vistaTarget);
  if (vistaSettle?.village?.vistaTarget) {
    const [vx, vz] = vistaSettle.village.vistaTarget;
    const gy = hf.heights[columnGridIndex(hf, vx, vz)]!;
    return [vx, Math.max(gy, vistaSettle.padElevation, hf.seaLevel) + 3.5, vz];
  }
  const primarySettle =
    product.settlements.find((s) => s.village || s.placements.length > 0) ?? product.settlements[0];
  if (primarySettle) {
    const pt =
      primarySettle.village?.plazaCenter ??
      primarySettle.village?.fortification?.gatehouses[0]?.pos ??
      primarySettle.at;
    const gy = hf.heights[columnGridIndex(hf, pt[0], pt[1])]!;
    return [pt[0], Math.max(gy, primarySettle.padElevation, hf.seaLevel) + 3.5, pt[1]];
  }
  const bridge = product.bridges[0];
  if (bridge) {
    return [
      bridge.position[0],
      Math.max(bridge.position[1], hf.seaLevel) + 2.5,
      bridge.position[2],
    ];
  }
  const wf = product.waterfalls[0];
  if (wf) {
    return [
      (wf.top[0] + wf.bottom[0]) * 0.5,
      Math.max((wf.top[1] + wf.bottom[1]) * 0.5, hf.seaLevel) + 1.5,
      (wf.top[2] + wf.bottom[2]) * 0.5,
    ];
  }
  const lm = product.landmarks[0];
  if (lm) return [lm.position[0], Math.max(lm.position[1], hf.seaLevel) + 3.5, lm.position[2]];
  return pickHighestReliefRiverBend(product) ?? pickFallbackReliefTarget(product);
};

const readAnchorSunAzimuthRad = (product: WorldProduct): number => {
  const stages = product.worldState.timeStages;
  const anchor = stages.find((s) => s.stage === product.worldState.defaultStage) ?? stages[0];
  const azDeg = anchor?.sunAzimuthDeg ?? product.look.sun.azimuthDeg;
  return (azDeg * Math.PI) / 180;
};

const checkCandidateClearance = (
  product: WorldProduct,
  camPos: readonly [number, number, number],
  target: readonly [number, number, number],
  enforceInterior: boolean,
): boolean => {
  const hf = product.heightfield;
  const half = hf.size * 0.5 - 2;
  if (enforceInterior && (Math.abs(camPos[0]) > half || Math.abs(camPos[2]) > half)) {
    return false;
  }
  const camSurf = sampleSurfaceAndStructureAt(product, camPos[0], camPos[2]);
  const minCamY = Math.max(camSurf.groundY + 6, hf.seaLevel + 4, camSurf.structY + 2.5);
  if (camPos[1] < minCamY) return false;
  for (let i = 1; i <= 18; i += 1) {
    const t = (i / 20) * 0.9;
    const rx = camPos[0] + (target[0] - camPos[0]) * t;
    const ry = camPos[1] + (target[1] - camPos[1]) * t;
    const rz = camPos[2] + (target[2] - camPos[2]) * t;
    const s = sampleSurfaceAndStructureAt(product, rx, rz);
    if (ry < Math.max(s.groundY, s.waterY, s.structY) + 2.5) return false;
  }
  return true;
};

const scoreScenicCandidate = (
  product: WorldProduct,
  camPos: readonly [number, number, number],
  target: readonly [number, number, number],
  sunAzRad: number,
): number => {
  const hf = product.heightfield;
  const vx = camPos[0] - target[0];
  const vz = camPos[2] - target[2];
  const vLen = Math.hypot(vx, vz) || 1;
  const sunDot = (vx / vLen) * Math.sin(sunAzRad) + (vz / vLen) * Math.cos(sunAzRad);
  const sunAngleDeg = (Math.acos(Math.max(-1, Math.min(1, sunDot))) * 180) / Math.PI;
  const sunScore =
    sunAngleDeg >= 45 && sunAngleDeg <= 125
      ? 1.5 - Math.abs(sunAngleDeg - 85) / 80
      : Math.max(0, 0.45 - Math.min(Math.abs(sunAngleDeg - 45), Math.abs(sunAngleDeg - 125)) / 90);
  let [waterHits, roadHits, bridgeBonus] = [0, 0, 0];
  for (let i = 1; i <= 10; i += 1) {
    const t = 0.15 + (i / 10) * 0.65;
    const px = camPos[0] + (target[0] - camPos[0]) * t;
    const pz = camPos[2] + (target[2] - camPos[2]) * t;
    const idx = columnGridIndex(hf, px, pz);
    if (hf.riverMask[idx]! >= 0.15 || hf.waterLevel[idx]! > hf.heights[idx]! + 0.05) waterHits += 1;
    if (hf.roadMask[idx]! >= 0.15) roadHits += 1;
    if (product.bridges.some((b) => Math.hypot(px - b.position[0], pz - b.position[2]) <= 12)) {
      bridgeBonus = 0.45;
    }
  }
  return sunScore + Math.min(0.4, waterHits * 0.08) + Math.min(0.3, roadHits * 0.06) + bridgeBonus;
};

const fallbackElevatedSpawn = (
  product: WorldProduct,
  target: readonly [number, number, number],
  sunAzRad: number,
): readonly [number, number, number] => {
  const hf = product.heightfield;
  const baseDist = hf.size < 96 ? Math.min(44, hf.size * 0.4) : 52;
  const enforceInterior = product.source.terrain.edge === 'landlocked' && hf.size >= 96;
  for (const elDeg of [32, 44, 58]) {
    const el = (elDeg * Math.PI) / 180;
    for (let k = 0; k < 8; k += 1) {
      const az = sunAzRad + ((60 + k * 45) * Math.PI) / 180;
      const pos: readonly [number, number, number] = [
        target[0] + Math.sin(az) * Math.cos(el) * baseDist,
        target[1] + Math.sin(el) * baseDist,
        target[2] + Math.cos(az) * Math.cos(el) * baseDist,
      ];
      if (checkCandidateClearance(product, pos, target, enforceInterior)) return pos;
    }
  }
  const az = sunAzRad + (75 * Math.PI) / 180;
  const halfClamp = Math.max(8, hf.size * 0.5 - 4);
  const cx = Math.max(-halfClamp, Math.min(halfClamp, target[0] + Math.sin(az) * baseDist * 0.8));
  const cz = Math.max(-halfClamp, Math.min(halfClamp, target[2] + Math.cos(az) * baseDist * 0.8));
  const surf = sampleSurfaceAndStructureAt(product, cx, cz);
  return [cx, Math.max(surf.groundY + 18, hf.seaLevel + 16, surf.structY + 8, target[1] + 24), cz];
};

/**
 * 16-Candidate Visibility & Sun-Angle Scenic Director Solver (`8 azimuths × 2 elevations`):
 * selects a hero focal target and picks the best unobstructed golden three-quarter vista.
 */
export const resolveWorldCameraSpawn = (product: WorldProduct): WorldCameraSpawn => {
  const hf = product.heightfield;
  const target = selectHeroFocalTarget(product);
  const sunAzRad = readAnchorSunAzimuthRad(product);
  const enforceInterior = product.source.terrain.edge === 'landlocked' && hf.size >= 96;
  const distScale = hf.size < 96 ? Math.min(1, (hf.size * 0.42) / 52) : 1;
  const tiers: readonly (readonly [number, number])[] = [
    [17, 48 * distScale],
    [23, 62 * distScale],
  ];
  let bestPos: readonly [number, number, number] | null = null;
  let bestScore = -Infinity;
  for (let k = 0; k < 8; k += 1) {
    const az = sunAzRad + ((60 + k * 45) * Math.PI) / 180;
    for (const [elDeg, dist] of tiers) {
      const el = (elDeg * Math.PI) / 180;
      const cand: readonly [number, number, number] = [
        target[0] + Math.sin(az) * Math.cos(el) * dist,
        target[1] + Math.sin(el) * dist,
        target[2] + Math.cos(az) * Math.cos(el) * dist,
      ];
      if (!checkCandidateClearance(product, cand, target, enforceInterior)) continue;
      const score = scoreScenicCandidate(product, cand, target, sunAzRad);
      if (score > bestScore) {
        bestScore = score;
        bestPos = cand;
      }
    }
  }
  const pos = bestPos ?? fallbackElevatedSpawn(product, target, sunAzRad);
  return {
    position: [round2(pos[0]), round2(pos[1]), round2(pos[2])],
    target: [round2(target[0]), round2(target[1]), round2(target[2])],
    fovDeg: product.cameraViews.camera.fov,
    minDistance: 6,
    maxDistance: Math.max(120, Math.round(hf.size * 1.4)),
  };
};

const resolveAzimuthRad = (size: number, camera?: WorldCameraOptions): number =>
  camera?.azimuth !== undefined
    ? (camera.azimuth * Math.PI) / 180
    : Math.atan2(-size * 0.44, size * 0.46);

const sampleLocalClearanceHeight = (
  product: WorldProduct,
  camX: number,
  camZ: number,
  lookX: number,
  lookZ: number,
  sinA: number,
  cosA: number,
): number => {
  const hf = product.heightfield;
  const [rx, rz] = [-cosA, sinA];
  const sideStep = hf.size * 0.04;
  let maxH = hf.seaLevel;
  for (let i = -1; i <= 8; i += 1) {
    const t = i * 0.04;
    const [bx, bz] = [camX + (lookX - camX) * t, camZ + (lookZ - camZ) * t];
    for (let s = -1; s <= 1; s += 1) {
      const idx = columnGridIndex(hf, bx + rx * sideStep * s, bz + rz * sideStep * s);
      maxH = Math.max(maxH, hf.heights[idx]!, hf.waterLevel[idx]!);
    }
  }
  return maxH;
};

const frameOceanCamera: CameraFramingStrategy = (product, camera) => {
  const hf = product.heightfield;
  const lookY = hf.seaLevel + (hf.heightMax - hf.seaLevel) * 0.28;
  const zoom = Math.max(0.1, camera?.zoom ?? 1);
  const baseHoriz = Math.hypot(-hf.size * 0.44, hf.size * 0.46);
  const az = resolveAzimuthRad(hf.size, camera);
  const horizDist = baseHoriz / zoom;
  const defaultCamY = Math.max(hf.heightMax * 0.72, hf.seaLevel + 82);
  const camY =
    camera?.elevation !== undefined
      ? lookY + horizDist * Math.tan((clampElevationDeg(camera.elevation) * Math.PI) / 180)
      : lookY + (defaultCamY - lookY) / zoom;
  return {
    camPos: [Math.sin(az) * horizDist, camY, Math.cos(az) * horizDist],
    lookAt: [0, lookY, 0],
  };
};

const frameLandlockedCamera: CameraFramingStrategy = (product, camera) => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const zoom = Math.max(0.1, camera?.zoom ?? 1);
  const az = resolveAzimuthRad(hf.size, camera);
  const [sinA, cosA] = [Math.sin(az), Math.cos(az)];
  const edgeDist = half / Math.max(Math.abs(sinA), Math.abs(cosA), 1e-6);
  const baseHoriz = edgeDist * 0.66;
  const horizDist = Math.min(baseHoriz / zoom, edgeDist * 0.72);
  const [camX, camZ] = [sinA * horizDist, cosA * horizDist];
  const lookOffset = Math.min(hf.size * 0.04, horizDist * 0.25);
  const [lookX, lookZ] = [-sinA * lookOffset, -cosA * lookOffset];
  const lookY = hf.seaLevel + (hf.heightMax - hf.seaLevel) * 0.24;
  const localMax = sampleLocalClearanceHeight(product, camX, camZ, lookX, lookZ, sinA, cosA);
  const minSafeY = localMax + Math.max(8, hf.size * 0.06);
  const effectiveZoom = baseHoriz / Math.max(1e-6, horizDist);
  const defaultCamY = Math.max(hf.heightMax * 0.72, minSafeY);
  const camY =
    camera?.elevation !== undefined
      ? Math.max(
          minSafeY,
          lookY + horizDist * Math.tan((clampElevationDeg(camera.elevation) * Math.PI) / 180),
        )
      : Math.max(minSafeY, lookY + (defaultCamY - lookY) / effectiveZoom);
  return {
    camPos: [camX, camY, camZ],
    lookAt: [lookX, lookY, lookZ],
  };
};

const CAMERA_FRAMING_STRATEGIES: Readonly<Record<WorldTerrainEdge, CameraFramingStrategy>> = {
  ocean: frameOceanCamera,
  landlocked: frameLandlockedCamera,
};

/** Resolves default scenic director camera spawn or directional override framing. */
export const resolveWorldCameraFraming = (
  product: WorldProduct,
  camera?: WorldCameraOptions,
): WorldCameraFraming => {
  if (
    camera?.azimuth === undefined &&
    camera?.elevation === undefined &&
    camera?.zoom === undefined
  ) {
    const spawn = resolveWorldCameraSpawn(product);
    return { camPos: spawn.position, lookAt: spawn.target };
  }
  return CAMERA_FRAMING_STRATEGIES[product.source.terrain.edge](product, camera);
};
