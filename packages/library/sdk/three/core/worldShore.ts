import * as THREE from 'three';
import { clamp01 } from './worldAtmoMath';
import type { AshfoxWaterElevationGrid } from './worldWaterMath';

interface AshfoxShoreUniforms {
  readonly uAshfoxShoreMap: { value: THREE.DataTexture };
  readonly uAshfoxShoreBounds: { value: THREE.Vector4 };
  readonly uAshfoxShoreRange: { value: THREE.Vector4 };
}

const SHORE_NEIGHBORS: readonly (readonly [number, number, number])[] = [
  [-1, 0, 1],
  [1, 0, 1],
  [0, -1, 1],
  [0, 1, 1],
  [-1, -1, 0.72],
  [1, -1, 0.72],
  [-1, 1, 0.72],
  [1, 1, 0.72],
];

function createShoreTexture(data: Uint8Array, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function packShoreGridTexture(
  grid: AshfoxWaterElevationGrid | null,
  existing: THREE.DataTexture | null,
) {
  if (!grid || grid.cols <= 0 || grid.rows <= 0) return null;
  const { cols, rows, wetMask, maxWaterY, minX, minZ, cellSize } = grid;
  let [minH, maxH] = [Infinity, -Infinity];
  const total = cols * rows;
  for (let i = 0; i < total; i += 1) {
    const wy = wetMask[i] === 1 ? maxWaterY[i]! : NaN;
    if (Number.isFinite(wy)) {
      if (wy < minH) minH = wy;
      if (wy > maxH) maxH = wy;
    }
  }
  if (!Number.isFinite(minH)) return null;
  minH -= 1;
  const spanH = Math.max(1, maxH + 1 - minH);
  const reusable =
    existing &&
    existing.image.width === cols &&
    existing.image.height === rows &&
    existing.image.data instanceof Uint8Array &&
    existing.image.data.length === total * 4;
  const data = reusable ? (existing.image.data as Uint8Array) : new Uint8Array(total * 4);
  let dirty = !reusable;
  for (let gz = 0; gz < rows; gz += 1) {
    for (let gx = 0; gx < cols; gx += 1) {
      const idx = gz * cols + gx;
      let [wy, prox] = [-Infinity, 0];
      if (wetMask[idx] === 1 && Number.isFinite(maxWaterY[idx])) {
        [wy, prox] = [maxWaterY[idx]!, 1];
      } else {
        for (const [dx, dz, w] of SHORE_NEIGHBORS) {
          const [nx, nz] = [gx + dx, gz + dz];
          if (nx < 0 || nx >= cols || nz < 0 || nz >= rows) continue;
          const nIdx = nz * cols + nx;
          const nw = wetMask[nIdx] === 1 ? maxWaterY[nIdx]! : NaN;
          if (Number.isFinite(nw) && (w > prox || (w === prox && nw > wy))) [prox, wy] = [w, nw];
        }
      }
      const o = idx * 4;
      const valid = prox > 0 && Number.isFinite(wy);
      const q = valid ? Math.round(clamp01((wy - minH) / spanH) * 65535) : 0;
      const [r, g, b] = [(q >> 8) & 0xff, q & 0xff, valid ? Math.round(prox * 255) : 0];
      if (data[o] !== r || data[o + 1] !== g || data[o + 2] !== b || data[o + 3] !== 255) {
        [data[o], data[o + 1], data[o + 2], data[o + 3]] = [r, g, b, 255];
        dirty = true;
      }
    }
  }
  const texture = reusable ? existing : createShoreTexture(data, cols, rows);
  if (reusable && dirty) texture.needsUpdate = true;
  return {
    texture,
    minH,
    spanH,
    minX,
    minZ,
    invSpanX: 1 / Math.max(1e-4, cols * cellSize),
    invSpanZ: 1 / Math.max(1e-4, rows * cellSize),
  };
}

export function createWorldShoreStore() {
  const emptyTexture = createShoreTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  let owned: THREE.DataTexture | null = null;
  return {
    emptyTexture,
    update(grid: AshfoxWaterElevationGrid | null, uniforms: AshfoxShoreUniforms): void {
      const packed = packShoreGridTexture(grid, owned);
      if (owned && owned !== packed?.texture) owned.dispose();
      owned = packed?.texture ?? null;
      uniforms.uAshfoxShoreMap.value = owned ?? emptyTexture;
      uniforms.uAshfoxShoreBounds.value.set(
        packed?.minX ?? 0,
        packed?.minZ ?? 0,
        packed?.invSpanX ?? 0,
        packed?.invSpanZ ?? 0,
      );
      uniforms.uAshfoxShoreRange.value.set(
        packed?.minH ?? 0,
        packed?.spanH ?? 1,
        packed ? 1 : 0,
        0,
      );
    },
    dispose(): void {
      owned?.dispose();
      owned = null;
      emptyTexture.dispose();
    },
  };
}
