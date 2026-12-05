import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldTerrainEdge } from '../../../../project/world/contract';

export interface WorldCameraOptions {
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
  const half = hf.size * 0.5;
  const [rx, rz] = [-cosA, sinA];
  const sideStep = hf.size * 0.04;
  let maxH = hf.seaLevel;
  for (let i = -1; i <= 8; i += 1) {
    const t = i * 0.04;
    const bx = camX + (lookX - camX) * t;
    const bz = camZ + (lookZ - camZ) * t;
    for (let s = -1; s <= 1; s += 1) {
      const wx = bx + rx * sideStep * s;
      const wz = bz + rz * sideStep * s;
      const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
      const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
      const idx = gz * hf.gridSize + gx;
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

/** Resolves edge-aware 3D vista camera placement (`ocean` over-water vs `landlocked` interior rim). */
export const resolveWorldCameraFraming = (
  product: WorldProduct,
  camera?: WorldCameraOptions,
): WorldCameraFraming => CAMERA_FRAMING_STRATEGIES[product.source.terrain.edge](product, camera);
