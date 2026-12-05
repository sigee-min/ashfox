import { fbm2d, hash2d } from './noise';

interface CragProtectMask {
  readonly lockedPads?: Uint8Array;
  readonly riverMask?: Float32Array;
  readonly roadMask?: Float32Array;
  readonly waterLevel?: Float32Array;
  readonly seaLevel?: number;
  readonly protectedDiscs?: readonly (readonly [number, number, number])[];
  readonly protectedBoxes?: readonly (readonly [number, number, number, number])[];
}

const sampleSnapBilinear = (
  snap: Float32Array,
  gridSize: number,
  gx: number,
  gz: number,
): number => {
  const max = gridSize - 1;
  const cx = gx < 0 ? 0 : gx > max ? max : gx;
  const cz = gz < 0 ? 0 : gz > max ? max : gz;
  const x0 = Math.floor(cx);
  const z0 = Math.floor(cz);
  const [x1, z1] = [x0 < max ? x0 + 1 : max, z0 < max ? z0 + 1 : max];
  const [tx, tz] = [cx - x0, cz - z0];
  const [a, b] = [snap[z0 * gridSize + x0]!, snap[z0 * gridSize + x1]!];
  const [c, d] = [snap[z1 * gridSize + x0]!, snap[z1 * gridSize + x1]!];
  return a + (b - a) * tx + (c - a) * tz + (a - b - c + d) * tx * tz;
};

const hasNearbyWater = (
  x: number,
  z: number,
  gridSize: number,
  riverMask?: Float32Array,
  waterLevel?: Float32Array,
): boolean => {
  const [z0, z1] = [Math.max(0, z - 2), Math.min(gridSize - 1, z + 2)];
  const [x0, x1] = [Math.max(0, x - 2), Math.min(gridSize - 1, x + 2)];
  for (let nz = z0; nz <= z1; nz += 1) {
    const row = nz * gridSize;
    for (let nx = x0; nx <= x1; nx += 1) {
      const ni = row + nx;
      if ((riverMask?.[ni] ?? 0) > 0.05 || (waterLevel?.[ni] ?? -1e6) > -1e5) return true;
    }
  }
  return false;
};

const isProtectedCragCell = (
  x: number,
  z: number,
  gridSize: number,
  cellSize: number,
  halfWorld: number,
  idx: number,
  snapH: number,
  mask: CragProtectMask,
): boolean => {
  const seaLevel = mask.seaLevel ?? 0;
  if (
    mask.lockedPads?.[idx] ||
    (mask.riverMask?.[idx] ?? 0) > 0.05 ||
    (mask.roadMask?.[idx] ?? 0) > 0.05 ||
    snapH <= seaLevel + 3 ||
    (mask.waterLevel?.[idx] ?? -1e6) > -1e5 ||
    hasNearbyWater(x, z, gridSize, mask.riverMask, mask.waterLevel)
  ) {
    return true;
  }
  const [wx, wz] = [x * cellSize - halfWorld, z * cellSize - halfWorld];
  for (const [cx, cz, rSq] of mask.protectedDiscs ?? []) {
    const [dx, dz] = [wx - cx, wz - cz];
    if (dx * dx + dz * dz <= rSq) return true;
  }
  for (const [minX, minZ, maxX, maxZ] of mask.protectedBoxes ?? []) {
    if (wx >= minX && wx <= maxX && wz >= minZ && wz <= maxZ) return true;
  }
  return false;
};

const buildCragProtectMask = (
  settlements: readonly {
    readonly at: readonly [number, number];
    readonly radius: number;
    readonly safeZone: number;
  }[],
  zones: readonly {
    readonly bounds: {
      readonly minX: number;
      readonly minZ: number;
      readonly maxX: number;
      readonly maxZ: number;
    };
  }[],
  lockedPads: Uint8Array,
  riverMask: Float32Array,
  roadMask: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
): CragProtectMask => ({
  lockedPads,
  riverMask,
  roadMask,
  waterLevel,
  seaLevel,
  protectedDiscs: settlements.map((s) => {
    const r = Math.max(s.radius, s.safeZone) + 4;
    return [s.at[0], s.at[1], r * r] as const;
  }),
  protectedBoxes: zones.map(
    (z) => [z.bounds.minX - 2, z.bounds.minZ - 2, z.bounds.maxX + 2, z.bounds.maxZ + 2] as const,
  ),
});

/** Injects 1 m domain-warped crag/fracture noise on steep unprotected slopes prior to quantization. */
export const applyProtectedCragFracture = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  seed: number,
  seaLevel: number,
  zones: readonly {
    readonly bounds: {
      readonly minX: number;
      readonly minZ: number;
      readonly maxX: number;
      readonly maxZ: number;
    };
  }[],
  hydro: { readonly riverMask: Float32Array; readonly waterLevel: Float32Array },
  layout: {
    readonly settlements: readonly {
      readonly at: readonly [number, number];
      readonly radius: number;
      readonly safeZone: number;
    }[];
    readonly lockedPads: Uint8Array;
    readonly roadMask: Float32Array;
  },
): void => {
  const mask = buildCragProtectMask(
    layout.settlements,
    zones,
    layout.lockedPads,
    hydro.riverMask,
    layout.roadMask,
    hydro.waterLevel,
    seaLevel,
  );
  applySlopeCragFracture(heights, gridSize, cellSize, seed, mask);
};

const applySlopeCragFracture = (
  heights: Float32Array,
  gridSize: number,
  cellSize: number,
  seed: number,
  mask: CragProtectMask = {},
): void => {
  if (gridSize < 16) return;
  const snap = Float32Array.from(heights);
  const [inv2Cell, invCell] = [0.5 / Math.max(1, cellSize), 1 / Math.max(1, cellSize)];
  const halfWorld = (gridSize - 1) * cellSize * 0.5;
  const minFloor = (mask.seaLevel ?? 0) + 3;
  for (let z = 1; z < gridSize - 1; z += 1) {
    const rowBase = z * gridSize;
    const wz = z * cellSize;
    for (let x = 1; x < gridSize - 1; x += 1) {
      const idx = rowBase + x;
      if (isProtectedCragCell(x, z, gridSize, cellSize, halfWorld, idx, snap[idx]!, mask)) continue;
      const gx = (snap[idx + 1]! - snap[idx - 1]!) * inv2Cell;
      const gz = (snap[idx + gridSize]! - snap[idx - gridSize]!) * inv2Cell;
      const slope = Math.hypot(gx, gz);
      if (slope <= 0.55) continue;
      const t = Math.min(1, (slope - 0.55) / 1.45);
      const weight = t * t * (3 - 2 * t);
      const wx = x * cellSize;
      const dwX = fbm2d(wx * 0.18, wz * 0.18, seed + 511, 3) * 1.5 * weight;
      const dwZ = fbm2d(wx * 0.18, wz * 0.18, seed + 577, 3) * 1.5 * weight;
      const warped = sampleSnapBilinear(snap, gridSize, x + dwX * invCell, z + dwZ * invCell);
      const ridge = Math.abs(fbm2d((wx + dwX) * 0.34, (wz + dwZ) * 0.34, seed + 613, 3));
      const fracture = (1 - ridge * 2) * 0.65 + (hash2d(x, z, seed + 887) - 0.5) * 0.12;
      const nextH = Math.max(minFloor, warped + fracture * weight);
      heights[idx] = Math.max(-511, Math.min(511, nextH));
    }
  }
};
