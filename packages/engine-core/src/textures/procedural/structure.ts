import { clamp01 } from '@ashfox/internal-contracts';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxBlockSettings,
  type BlockTilePx,
} from '../../settings';
import { linearChannelToSrgb } from '../colorSpace';
import { clamp } from './noise';
import type { StructureTexel } from './structureBase';
import { STRUCTURE_TILE_SPECS } from './structureSpecs';

export interface StructureProceduralSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  readonly height: Float32Array;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  readonly metallic: Float32Array;
  readonly normals: Float32Array;
  readonly alphaMask: Uint8Array;
}

export const STRUCTURE_TILE_IDS: ReadonlySet<string> = new Set(Object.keys(STRUCTURE_TILE_SPECS));

export const isSeedInvariantStructureTile = (tileId: string): boolean =>
  STRUCTURE_TILE_SPECS[tileId]?.seedInvariant === true;

const writePixelAoNormal = (
  height: Float32Array,
  n: number,
  x: number,
  y0: number,
  ym1: number,
  yp1: number,
  yms: number,
  yps: number,
  step: number,
  aoStrength: number,
  scale: number,
  ao: Float32Array,
  normals: Float32Array,
): void => {
  const wrap = (v: number): number => ((v % n) + n) % n;
  const i = y0 + x;
  const [xm1, xp1, xms, xps] = [wrap(x - 1), wrap(x + 1), wrap(x - step), wrap(x + step)];
  const c = height[i]!;
  const avgNear =
    (height[y0 + xm1]! + height[y0 + xp1]! + height[ym1 + x]! + height[yp1 + x]!) * 0.25;
  const avgWide =
    (height[yms + xms]! + height[yms + xps]! + height[yps + xms]! + height[yps + xps]!) * 0.25;
  const dip = Math.max(0, avgNear - c) * 1.4 + Math.max(0, avgWide - c) * 0.9;
  ao[i] = clamp(1 - dip * 1.85 * aoStrength, 0.44, 1);
  const gx =
    (height[ym1 + xp1]! +
      2 * height[y0 + xp1]! +
      height[yp1 + xp1]! -
      height[ym1 + xm1]! -
      2 * height[y0 + xm1]! -
      height[yp1 + xm1]!) /
    8;
  const gy =
    (height[yp1 + xm1]! +
      2 * height[yp1 + x]! +
      height[yp1 + xp1]! -
      height[ym1 + xm1]! -
      2 * height[ym1 + x]! -
      height[ym1 + xp1]!) /
    8;
  const [nx, ny] = [-gx * scale, gy * scale];
  const len = Math.hypot(nx, ny, 1);
  normals[i * 3] = nx / len;
  normals[i * 3 + 1] = ny / len;
  normals[i * 3 + 2] = 1 / len;
};

const computeAoAndNormals = (
  height: Float32Array,
  alphaMask: Uint8Array,
  n: number,
  aoStrength: number,
  normalDepthM: number,
): { readonly ao: Float32Array; readonly normals: Float32Array } => {
  const ao = new Float32Array(n * n);
  const normals = new Float32Array(n * n * 3);
  const step = Math.max(1, Math.round(n / 64));
  const scale = normalDepthM * n;
  const wrap = (v: number): number => ((v % n) + n) % n;
  for (let y = 0; y < n; y += 1) {
    const [ym1, y0, yp1, yms, yps] = [
      wrap(y - 1) * n,
      y * n,
      wrap(y + 1) * n,
      wrap(y - step) * n,
      wrap(y + step) * n,
    ];
    for (let x = 0; x < n; x += 1) {
      const i = y0 + x;
      if (alphaMask[i] === 0) {
        ao[i] = 1;
        normals[i * 3 + 2] = 1;
      } else {
        writePixelAoNormal(
          height,
          n,
          x,
          y0,
          ym1,
          yp1,
          yms,
          yps,
          step,
          aoStrength,
          scale,
          ao,
          normals,
        );
      }
    }
  }
  return { ao, normals };
};

/** Synthesizes one 1m = 128px continuous mathematical PBR + Height + Cavity AO + Normal structure surface. */
export const synthesizeProceduralStructureTile = (
  tileId: string,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
  seed = 1,
  variant = 0,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): StructureProceduralSurface => {
  const spec = STRUCTURE_TILE_SPECS[tileId];
  if (!spec) throw new Error(`Unknown procedural structure tile: ${tileId}`);
  const count = size * size;
  const rgba = new Uint8Array(count * 4);
  const height = new Float32Array(count);
  const roughness = new Float32Array(count);
  const metallic = new Float32Array(count);
  const alphaMask = new Uint8Array(count);
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size;
      const px: StructureTexel = spec.sample(u, v, seed, variant);
      const i = y * size + x;
      const a = px.alpha ?? 255;
      rgba[i * 4] = Math.round(linearChannelToSrgb(px.rgb[0]) * 255);
      rgba[i * 4 + 1] = Math.round(linearChannelToSrgb(px.rgb[1]) * 255);
      rgba[i * 4 + 2] = Math.round(linearChannelToSrgb(px.rgb[2]) * 255);
      rgba[i * 4 + 3] = a;
      height[i] = clamp01(px.height);
      roughness[i] = clamp(px.roughness, 0.04, 1);
      metallic[i] = clamp01(px.metallic ?? spec.metallic);
      alphaMask[i] = a > 0 ? 1 : 0;
    }
  }
  const normalDepthM =
    0.025 *
    spec.normalScale *
    (blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength);
  const { ao, normals } = computeAoAndNormals(
    height,
    alphaMask,
    size,
    spec.aoStrength,
    normalDepthM,
  );
  return { size, rgba, height, ao, roughness, metallic, normals, alphaMask };
};
