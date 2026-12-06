import { clamp } from '@ashfox/internal-contracts';
import { linearChannelToSrgb, srgbChannelToLinear } from '../colorSpace';
import type { LinearTriple, TexelSample } from './contract';
import { buildBotanicalShootAtlas, type ShootRaster, type ShootSpecies } from './shootAtlas';

type LeafTileKind = 'broad' | 'birch' | 'needle' | 'frond';

interface TileSpec {
  readonly species: ShootSpecies;
  readonly region: string;
  readonly linGain: LinearTriple;
  readonly neutralLift: boolean;
}

const TILE_SPECS: Readonly<Record<LeafTileKind, TileSpec>> = {
  broad: {
    species: 'oak',
    region: 'prop_leaf_broad',
    linGain: [1.45, 1.12, 1.0],
    neutralLift: false,
  },
  birch: {
    species: 'birch',
    region: 'prop_leaf_birch',
    linGain: [1.0, 1.0, 1.0],
    neutralLift: false,
  },
  needle: {
    species: 'conifer',
    region: 'prop_leaf_needle',
    linGain: [5.2, 2.3, 3.6],
    neutralLift: false,
  },
  frond: {
    species: 'boxwood',
    region: 'prop_leaf_frond',
    linGain: [1.0, 1.0, 1.0],
    neutralLift: true,
  },
};

const TILE_CACHE = new Map<
  string,
  {
    readonly size: number;
    readonly rLin: Float32Array;
    readonly gLin: Float32Array;
    readonly bLin: Float32Array;
    readonly height: Float32Array;
    readonly rough: Float32Array;
    readonly alpha: Uint8Array;
    readonly region: string;
  }
>();

const modInt = (v: number, n: number): number => ((v % n) + n) % n;

const normalizeSampleRgb = (
  rLin: number,
  gLin: number,
  bLin: number,
  spec: TileSpec,
): LinearTriple => {
  if (!spec.neutralLift) {
    return [
      clamp(rLin * spec.linGain[0], 0, 1),
      clamp(gLin * spec.linGain[1], 0, 1),
      clamp(bLin * spec.linGain[2], 0, 1),
    ];
  }
  const rs = clamp(0.42 + linearChannelToSrgb(rLin) * 1.5, 0.49, 0.98);
  const gs = clamp(0.56 + linearChannelToSrgb(gLin) * 0.74, 0.62, 1.0);
  const bs = clamp(0.38 + linearChannelToSrgb(bLin) * 1.45, 0.4, 0.86);
  return [srgbChannelToLinear(rs), srgbChannelToLinear(gs), srgbChannelToLinear(bs)];
};

const downsampleBlock = (
  src: ShootRaster,
  spec: TileSpec,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): {
  readonly rgb: LinearTriple;
  readonly height: number;
  readonly rough: number;
  readonly alpha: number;
} => {
  let [rSum, gSum, bSum, hSum, roSum, aCnt, total] = [0, 0, 0, 0, 0, 0, 0];
  let [rAll, gAll, bAll, hAll, roAll] = [0, 0, 0, 0, 0];
  for (let sy = y0; sy < y1; sy += 1) {
    for (let sx = x0; sx < x1; sx += 1) {
      const i = sy * src.size + sx;
      const [rl, gl, bl] = [src.rLin[i]!, src.gLin[i]!, src.bLin[i]!];
      rAll += rl;
      gAll += gl;
      bAll += bl;
      hAll += src.height[i]!;
      roAll += src.rough[i]!;
      total += 1;
      if (src.alpha[i]) {
        rSum += rl;
        gSum += gl;
        bSum += bl;
        hSum += src.height[i]!;
        roSum += src.rough[i]!;
        aCnt += 1;
      }
    }
  }
  const opaque = aCnt >= Math.max(1, Math.ceil(total * 0.35));
  const div = opaque ? aCnt : Math.max(1, total);
  const rAvg = opaque ? rSum / div : rAll / div;
  const gAvg = opaque ? gSum / div : gAll / div;
  const bAvg = opaque ? bSum / div : bAll / div;
  const hAvg = opaque ? hSum / div : hAll / div;
  const roAvg = opaque ? roSum / div : roAll / div;
  return {
    rgb: normalizeSampleRgb(rAvg, gAvg, bAvg, spec),
    height: hAvg,
    rough: roAvg,
    alpha: opaque ? 1 : 0,
  };
};

const buildTileRaster = (kind: LeafTileKind, size: number) => {
  const key = `${kind}:${size}`;
  const hit = TILE_CACHE.get(key);
  if (hit) return hit;
  const spec = TILE_SPECS[kind];
  const src = buildBotanicalShootAtlas().quadrants[spec.species];
  const count = size * size;
  const rLin = new Float32Array(count);
  const gLin = new Float32Array(count);
  const bLin = new Float32Array(count);
  const height = new Float32Array(count);
  const rough = new Float32Array(count);
  const alpha = new Uint8Array(count);
  for (let py = 0; py < size; py += 1) {
    const y0 = Math.floor((py * src.size) / size);
    const y1 = Math.max(y0 + 1, Math.floor(((py + 1) * src.size) / size));
    for (let px = 0; px < size; px += 1) {
      const x0 = Math.floor((px * src.size) / size);
      const x1 = Math.max(x0 + 1, Math.floor(((px + 1) * src.size) / size));
      const cell = downsampleBlock(src, spec, x0, x1, y0, y1);
      const dst = py * size + px;
      rLin[dst] = cell.rgb[0];
      gLin[dst] = cell.rgb[1];
      bLin[dst] = cell.rgb[2];
      height[dst] = cell.height;
      rough[dst] = cell.rough;
      alpha[dst] = cell.alpha;
    }
  }
  const built = { size, rLin, gLin, bLin, height, rough, alpha, region: spec.region };
  TILE_CACHE.set(key, built);
  return built;
};

/** Samples a species-authentic directional botanical shoot tile from the 512x512 shoot atlas. */
export const sampleBotanicalLeafTile = (
  kind: LeafTileKind,
  u: number,
  v: number,
  size = 128,
): TexelSample => {
  const raster = buildTileRaster(kind, size);
  const px = modInt(Math.floor((((u % 1) + 1) % 1) * raster.size), raster.size);
  const py = modInt(Math.floor((((v % 1) + 1) % 1) * raster.size), raster.size);
  const idx = py * raster.size + px;
  return {
    rgb: [raster.rLin[idx]!, raster.gLin[idx]!, raster.bLin[idx]!],
    height: raster.height[idx]!,
    roughness: raster.rough[idx]!,
    alpha: raster.alpha[idx]!,
    region: raster.region,
  };
};
