import type { TreeSpeciesMeta } from './treeCatalog';
import type { WorldTreeVariant } from './treeVariant';

type HeightBounds = Pick<TreeSpeciesMeta, 'minHeightM' | 'maxHeightM' | 'maxSpreadM'> &
  Partial<Pick<TreeSpeciesMeta, 'speciesId'>>;

const DERIVED_CACHE = new WeakMap<WorldTreeVariant, Map<string, WorldTreeVariant>>();
const BASE_VARIANT = new WeakMap<WorldTreeVariant, WorldTreeVariant>();

const canonicalVariant = (variant: WorldTreeVariant): WorldTreeVariant =>
  BASE_VARIANT.get(variant) ?? variant;

const targetName = (bounds: HeightBounds, design: string): string =>
  bounds.speciesId ? `${bounds.speciesId}.${design}` : design;

const resolveMaxRadiusAllowed = (bounds: HeightBounds, design: string): number => {
  const maxSpreadM = bounds.maxSpreadM;
  if (!Number.isFinite(maxSpreadM) || maxSpreadM < 1) {
    throw new RangeError(
      `Tree ${targetName(bounds, design)} max spread ${maxSpreadM}m must be finite and at least 1m`,
    );
  }
  return Math.floor((maxSpreadM - 1) / 2);
};

/**
 * Resolves the integer voxel height above finished ground (top occupied cell + 1) from the
 * single authored `tree_species.height` range, canonical variant height and embed offset.
 */
const resolveTargetFinishedHeightM = (
  baseHeightM: number,
  bounds: HeightBounds,
  design: string,
  yEmbed: -1 | 0,
): number => {
  const { minHeightM: lo, maxHeightM: hi } = bounds;
  const target = targetName(bounds, design);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo <= 0 || hi < lo) {
    throw new RangeError(`Tree ${target} height range [${lo}, ${hi}]m must be finite and positive`);
  }
  const minInt = Math.ceil(lo);
  const maxInt = Math.floor(hi);
  if (minInt > maxInt) {
    throw new RangeError(`Tree ${target} height range [${lo}, ${hi}]m contains no whole metre`);
  }
  const authoredFinishedM = baseHeightM + yEmbed;
  if (authoredFinishedM < minInt) return minInt;
  if (authoredFinishedM > maxInt) return maxInt;
  return authoredFinishedM;
};

/** Maps a non-negative integer height cell `[y, y+1)` onto `[y0, y1]` with zero vertical gaps. */
const verticalSpan = (y: number, scaleY: number, maxTopY: number): readonly [number, number] => {
  if (y < 0) return [y, y];
  if (scaleY < 1) {
    const mapped = Math.min(maxTopY, Math.max(0, Math.round(y * scaleY)));
    return [mapped, mapped];
  }
  const y0 = Math.min(maxTopY, Math.max(0, Math.floor(y * scaleY)));
  const y1 = Math.min(maxTopY, Math.max(y0, Math.floor((y + 1) * scaleY - 1e-9)));
  return [y0, y1];
};

/**
 * Sign-symmetric horizontal coordinate interval preserving 26-connectivity and keeping
 * single-column trunks anchored on `0` (so street trees stay inside their grate pits).
 */
const horizontalSpan = (v: number, scaleXZ: number): readonly [number, number] => {
  if (v === 0) return [0, 0];
  const sign = v < 0 ? -1 : 1;
  const a = Math.abs(v);
  if (scaleXZ <= 1) {
    const c = sign * Math.round(a * scaleXZ);
    return [c, c];
  }
  const outer = Math.round(a * scaleXZ);
  const prev = Math.round((a - 1) * scaleXZ);
  const lo = outer - prev > 1 ? prev + 1 : outer;
  return sign > 0 ? [lo, outer] : [-outer, -lo];
};

const computeScaleXZ = (
  base: WorldTreeVariant,
  scaleY: number,
  maxRadiusAllowed: number,
): number => {
  if (base.maxRadius <= 0) return scaleY;
  return Math.min(scaleY, maxRadiusAllowed / base.maxRadius);
};

interface ResampledGrid {
  readonly voxels: Map<string, readonly [number, number, number, number]>;
  readonly leafSet: ReadonlySet<number>;
}

const isSingleColumnStem = (base: WorldTreeVariant): boolean => base.trunk.length <= 3;

const writeCellBox = (
  target: Map<string, readonly [number, number, number, number]>,
  xSpan: readonly [number, number],
  ySpan: readonly [number, number],
  zSpan: readonly [number, number],
  code: number,
  overwrite: boolean,
): void => {
  for (let y = ySpan[0]; y <= ySpan[1]; y += 1) {
    for (let z = zSpan[0]; z <= zSpan[1]; z += 1) {
      for (let x = xSpan[0]; x <= xSpan[1]; x += 1) {
        const key = `${x},${y},${z}`;
        if (overwrite || !target.has(key)) target.set(key, [x, y, z, code]);
      }
    }
  }
};

const resampleCells = (
  base: WorldTreeVariant,
  targetVariantHeightM: number,
  scaleXZ: number,
): ResampledGrid => {
  const scaleY = targetVariantHeightM / base.heightM;
  const maxTopY = targetVariantHeightM - 1;
  const leafSet = new Set<number>();
  base.grain.forEach((g, idx) => {
    if (g < 0) leafSet.add(idx);
  });
  const thickStem = !isSingleColumnStem(base) && scaleXZ >= 1.25;
  const stemTopY = Math.floor(targetVariantHeightM * 0.35);
  const voxels = new Map<string, readonly [number, number, number, number]>();

  for (const isLeafPass of [false, true]) {
    for (let i = 0; i < base.cells.length; i += 4) {
      const code = base.cells[i + 3]!;
      if (leafSet.has(code) !== isLeafPass) continue;
      const x = base.cells[i]!;
      const y = base.cells[i + 1]!;
      const z = base.cells[i + 2]!;
      const ySpan = verticalSpan(y, scaleY, maxTopY);
      const xSpan =
        !isLeafPass && thickStem && x === 0 && y >= 0 && ySpan[0] <= stemTopY
          ? ([-1, 1] as const)
          : horizontalSpan(x, scaleXZ);
      const zSpan =
        !isLeafPass && thickStem && z === 0 && y >= 0 && ySpan[0] <= stemTopY
          ? ([-1, 1] as const)
          : horizontalSpan(z, scaleXZ);
      writeCellBox(voxels, xSpan, ySpan, zSpan, code, !isLeafPass);
    }
  }
  return { voxels, leafSet };
};

const finalizeVariant = (
  base: WorldTreeVariant,
  { voxels, leafSet }: ResampledGrid,
): WorldTreeVariant => {
  const sorted = [...voxels.values()].sort((a, b) => a[1] - b[1] || a[2] - b[2] || a[0] - b[0]);
  const cells: number[] = [];
  const rootSet = new Set<string>();
  const rootFootprint: number[] = [];
  const barkAt = new Set<string>();
  let lowLeaf = Infinity;
  let [x0, y0, z0, x1, y1, z1] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  let [top, maxRadius] = [0, 0];

  for (const [x, y, z, code] of sorted) {
    cells.push(x, y, z, code);
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    z0 = Math.min(z0, z);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
    z1 = Math.max(z1, z);
    top = Math.max(top, y + 1);
    maxRadius = Math.max(maxRadius, Math.abs(x), Math.abs(z));
    if (leafSet.has(code)) {
      lowLeaf = Math.min(lowLeaf, y);
    } else {
      barkAt.add(`${x},${y},${z}`);
      if (y <= 0) {
        const rk = `${x},${z}`;
        if (!rootSet.has(rk)) {
          rootSet.add(rk);
          rootFootprint.push(x, z);
        }
      }
    }
  }

  const trunk: number[] = [];
  for (const rk of rootSet) {
    const [rx, rz] = rk.split(',').map(Number) as [number, number];
    if (!barkAt.has(`${rx},0,${rz}`)) continue;
    let colTop = 0;
    while (barkAt.has(`${rx},${colTop + 1},${rz}`)) colTop += 1;
    trunk.push(rx, rz, colTop);
  }

  return Object.freeze({
    design: base.design,
    palette: base.palette,
    grain: base.grain,
    cells,
    trunk,
    rootFootprint,
    heightM: top,
    maxRadius,
    canopyClearanceM: Number.isFinite(lowLeaf) ? lowLeaf : null,
    bounds: cells.length ? ([x0, y0, z0, x1, y1, z1] as const) : null,
  });
};

/**
 * Derives and caches a deterministic, 26-connected `WorldTreeVariant` whose actual highest
 * occupied cell top equals `targetVariantHeightM` above local `y = 0`, scaling trunk girth,
 * branches and crown proportionally within `species.maxSpreadM`.
 */
const deriveTreeVariantForHeight = (
  base: WorldTreeVariant,
  targetVariantHeightM: number,
  maxRadiusAllowed: number,
): WorldTreeVariant => {
  if (base.heightM <= 0 || base.cells.length === 0) {
    return base;
  }
  if (targetVariantHeightM === base.heightM && base.maxRadius <= maxRadiusAllowed) {
    return base;
  }
  const scaleY = targetVariantHeightM / base.heightM;
  const scaleXZ = computeScaleXZ(base, scaleY, maxRadiusAllowed);
  const key = `${targetVariantHeightM}:${maxRadiusAllowed}`;
  let cache = DERIVED_CACHE.get(base);
  if (!cache) {
    cache = new Map();
    DERIVED_CACHE.set(base, cache);
  }
  const hit = cache.get(key);
  if (hit) return hit;
  const derived = finalizeVariant(base, resampleCells(base, targetVariantHeightM, scaleXZ));
  BASE_VARIANT.set(derived, base);
  cache.set(key, derived);
  return derived;
};

/**
 * Resolves the concrete voxel variant for a placement from its canonical original, species
 * height authority and embed offset (`yEmbed`), rejecting intervals with no whole metre or
 * spread limits narrower than a single occupied metre.
 */
export const resolveTreeVariantForPlacement = (
  input: WorldTreeVariant,
  species: HeightBounds,
  yEmbed: -1 | 0,
): WorldTreeVariant => {
  const base = canonicalVariant(input);
  const maxRadiusAllowed = resolveMaxRadiusAllowed(species, base.design);
  const finishedM = resolveTargetFinishedHeightM(base.heightM, species, base.design, yEmbed);
  return deriveTreeVariantForHeight(base, finishedM - yEmbed, maxRadiusAllowed);
};

/** Widest actual derived crown radius across all variants for chunk margin sizing. */
export const maxDerivedTreeRadius = (
  species: HeightBounds | undefined,
  variants: readonly WorldTreeVariant[],
): number => {
  let reach = 0;
  for (const v of variants) {
    const base = canonicalVariant(v);
    if (!species) {
      reach = Math.max(reach, base.maxRadius);
      continue;
    }
    for (const yEmbed of [0, -1] as const) {
      reach = Math.max(reach, resolveTreeVariantForPlacement(base, species, yEmbed).maxRadius);
    }
  }
  return reach;
};
