import type { WorldProduct } from '../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../compiler/world/noise';

export const WORLD_LOD_DISTANCES: readonly [number, number, number] = [0, 96, 240];

export interface WorldChunkMeta {
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly heightMin: number;
  readonly heightMax: number;
  readonly worldHeightMin: number;
  readonly worldHeightMax: number;
  readonly lodDistances: readonly [number, number, number];
  readonly drawCallsLod0: number;
  readonly scatterCount: number;
  readonly poiCount: number;
  readonly settlements: readonly string[];
  readonly bridgeCount: number;
  readonly caveCount: number;
}

/** Encodes a normalized 16-bit little-endian height bin for one world chunk. */
export const encodeChunkHeightBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly bytes: Uint8Array; readonly min: number; readonly max: number } => {
  const hf = product.heightfield;
  const samples = hf.chunkQuads + 1;
  const arr = new Uint16Array(samples * samples);
  const span = Math.max(1e-3, hf.heightMax - hf.heightMin);
  let min = Infinity;
  let max = -Infinity;
  for (let z = 0; z < samples; z += 1) {
    const wz = originZ + (z / hf.chunkQuads) * hf.chunkSize;
    for (let x = 0; x < samples; x += 1) {
      const wx = originX + (x / hf.chunkQuads) * hf.chunkSize;
      const h = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz);
      min = Math.min(min, h);
      max = Math.max(max, h);
      arr[z * samples + x] = Math.round(
        Math.max(0, Math.min(1, (h - hf.heightMin) / span)) * 65535,
      );
    }
  }
  const bytes = new Uint8Array(arr.byteLength);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < arr.length; i += 1) view.setUint16(i * 2, arr[i]!, true);
  return { bytes, min, max };
};

/** Collects deterministic metadata for one terrain chunk artifact. */
export const collectChunkMeta = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  hBin: { readonly min: number; readonly max: number },
  drawCallsLod0: number,
  scatterCount: number,
  poiCount: number,
): WorldChunkMeta => {
  const hf = product.heightfield;
  const inChunk = (x: number, z: number) =>
    x >= originX && x < originX + hf.chunkSize && z >= originZ && z < originZ + hf.chunkSize;
  const settlements = product.settlements
    .filter(
      (s) =>
        s.at[0] >= originX - s.radius &&
        s.at[0] <= originX + hf.chunkSize + s.radius &&
        s.at[1] >= originZ - s.radius &&
        s.at[1] <= originZ + hf.chunkSize + s.radius,
    )
    .map((s) => s.name);
  return {
    cx,
    cz,
    boundsMin,
    boundsMax,
    heightMin: hBin.min,
    heightMax: hBin.max,
    worldHeightMin: hf.heightMin,
    worldHeightMax: hf.heightMax,
    lodDistances: WORLD_LOD_DISTANCES,
    drawCallsLod0,
    scatterCount,
    poiCount,
    settlements,
    bridgeCount: product.bridges.filter((b) => inChunk(b.position[0], b.position[2])).length,
    caveCount: product.caves.filter((c) => inChunk(c.entrance[0], c.entrance[2])).length,
  };
};
