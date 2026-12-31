import { oceanAt } from './ocean';
import { floorDiv } from './coords';
import { WATER_LAKE, WATER_NONE, WATER_OCEAN, type DrainageGrid, type WaterKind } from './types';
const INF = 0x3fffffff;
export interface SquareState {
  kind: WaterKind;
  level: number;
  root: number;
  rim: number;
}

// The drainage grid still owns the half-tick lake contour and its bank.
const lakeContour = (
  s: DrainageGrid,
  gx: number,
  gz: number,
  u: number,
  v: number,
  out: SquareState,
) => {
  if (gx < 0 || gz < 0 || gx >= s.nx - 1 || gz >= s.nz - 1) return;
  const a = gz * s.nx + gx,
    b = a + s.nx;
  let root = -1;
  for (const c of [a, a + 1, b, b + 1]) {
    if (s.lakeRoot[c]! >= 0) root = s.lakeRoot[c]!;
  }
  if (root < 0) return;
  const level = s.levelTicks[root]!;
  const S = s.stepBlocks;
  const num =
    s.rawTicks[a]! * (S - u) * (S - v) +
    s.rawTicks[a + 1]! * u * (S - v) +
    s.rawTicks[b]! * (S - u) * v +
    s.rawTicks[b + 1]! * u * v;
  if (num * 2 < (level * 2 - 1) * S * S) {
    out.kind = WATER_LAKE;
    out.level = level;
    out.root = root;
  } else out.rim = Math.max(level, out.rim);
};

export const evalSquareRim = (
  s: DrainageGrid,
  wx: number,
  wz: number,
  out: SquareState,
  ground: (x: number, z: number) => number,
): void => {
  const { ocean, tileBlocks: side, stepBlocks: step } = s;
  const x = wx - s.originX,
    z = wz - s.originZ;
  out.kind = WATER_NONE;
  out.level = 0;
  out.root = -1;
  out.rim = -INF;
  if (x < 0 || z < 0 || x >= ocean.width || z >= ocean.depth) {
    if (ground(wx, wz) < ocean.level) out.kind = WATER_OCEAN;
    out.level = ocean.level;
    return;
  }
  if (oceanAt(ocean, side, x, z)) {
    out.kind = WATER_OCEAN;
    out.level = ocean.level;
    return;
  }
  if (
    oceanAt(ocean, side, x - 1, z) ||
    oceanAt(ocean, side, x + 1, z) ||
    oceanAt(ocean, side, x, z - 1) ||
    oceanAt(ocean, side, x, z + 1)
  )
    out.rim = ocean.level;
  if (!s.lakes.length) return;
  const gx = floorDiv(x, step),
    gz = floorDiv(z, step);
  for (let iz = gz - (z % step === 0 ? 1 : 0); iz <= gz; iz++) {
    for (let ix = gx - (x % step === 0 ? 1 : 0); ix <= gx; ix++) {
      lakeContour(s, ix, iz, x - ix * step, z - iz * step, out);
      if (out.kind !== WATER_NONE) return;
    }
  }
};
