import * as THREE from 'three';
import { threeAdapter } from './adapter';

export const ASHFOX_CLOUD_LUT_SIZE = 256;

function hashCell2d(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function periodicNoise(u: number, v: number, period: number, seed: number): number {
  const px = (u - Math.floor(u)) * period;
  const py = (v - Math.floor(v)) * period;
  const x0 = Math.floor(px) % period;
  const y0 = Math.floor(py) % period;
  const x1 = (x0 + 1) % period;
  const y1 = (y0 + 1) % period;
  const fx = px - Math.floor(px);
  const fy = py - Math.floor(py);
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hashCell2d(x0, y0, seed);
  const b = hashCell2d(x1, y0, seed);
  const c = hashCell2d(x0, y1, seed);
  const d = hashCell2d(x1, y1, seed);
  const ab = a + (b - a) * ux;
  const cd = c + (d - c) * ux;
  return ab + (cd - ab) * uy;
}

function periodicFbm(
  u: number,
  v: number,
  basePeriod: number,
  octaves: number,
  seed: number,
): number {
  let sum = 0;
  let amp = 0.5;
  let period = basePeriod;
  for (let i = 0; i < octaves; i += 1) {
    sum += amp * periodicNoise(u + i * 0.17, v + i * 0.31, period, seed + i * 97);
    period *= 2;
    amp *= 0.5;
  }
  return sum;
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value * 255)));
}

/** Generates deterministic tileable 256x256 RGBA8 cloud FBM LUT bytes (R=cumulus, G=sun-offset, B=cirrus, A=puff). */
export function generateAshfoxCloudLutBytes(size = ASHFOX_CLOUD_LUT_SIZE): Uint8Array {
  const bytes = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const wx = periodicFbm(u, v, 3, 4, 11) * 0.14;
      const wy = periodicFbm(u + 0.37, v + 0.19, 3, 4, 29) * 0.14;
      const cumulus = periodicFbm(u + wx, v + wy, 4, 5, 53);
      const sunCoarse =
        periodicFbm(u + 0.045, v + 0.03, 4, 2, 53) * 0.72 +
        periodicFbm(u + 0.045, v + 0.03, 8, 2, 83) * 0.28;
      const cirrus = periodicFbm(u * 2.0 + 0.21, v + 0.43, 6, 4, 107);
      const puff = periodicFbm(u + wx + 0.13, v + wy + 0.29, 10, 4, 149);
      const off = (y * size + x) * 4;
      bytes[off] = clampByte(cumulus);
      bytes[off + 1] = clampByte(sunCoarse);
      bytes[off + 2] = clampByte(cirrus);
      bytes[off + 3] = clampByte(puff);
    }
  }
  return bytes;
}

/** Creates a seamless linear-filtered RGBA8 DataTexture for sky cloud LUT sampling. */
export function createAshfoxCloudLutTexture(size = ASHFOX_CLOUD_LUT_SIZE): THREE.DataTexture {
  const data = generateAshfoxCloudLutBytes(size);
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  threeAdapter().renderer.setColorSpace(tex, false);
  tex.needsUpdate = true;
  return tex;
}
