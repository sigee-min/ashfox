import type { ChartAuthoringTelemetry, GrainMode } from '../../../model/telemetry';
import { relativeLuminance } from '../../../textures/oklch';
import { forEachRect } from '../../rasterKernel';
import type { FaceDirection, PaintGrid, TextureRegion } from './textureRaster';

interface TonalBand {
  role: number;
  luma: number;
  samples: number;
  patches: number;
  area: number;
}
type TonalBands = Map<number, TonalBand>;

const recordTonalBand = (
  bands: TonalBands,
  grid: PaintGrid,
  i: number,
  interior: boolean,
  covered: Uint8Array,
  bit: number,
  sides?: Uint8Array,
): void => {
  const role = grid.values[i]!;
  const palette = grid.roles[role];
  if (palette?.kind !== 'ramp') return;
  const tone = grid.tones[i]!;
  const key = role * 5 + tone;
  let band = bands.get(key);
  if (!band) {
    band = { role, luma: relativeLuminance(palette.tones[tone]!), samples: 0, patches: 0, area: 0 };
    bands.set(key, band);
  }
  band.samples += 1;
  if (!interior) return;
  const side = sides?.[i];
  for (let j = i; j <= i + grid.width; j += grid.width) {
    if (grid.values[j] !== role || grid.tones[j] !== tone || sides?.[j] !== side) return;
    if (grid.values[j + 1] !== role || grid.tones[j + 1] !== tone || sides?.[j + 1] !== side)
      return;
  }
  band.patches += 1;
  for (let j = i; j <= i + grid.width; j += grid.width) {
    if ((covered[j]! & bit) === 0) ((band.area += 1), (covered[j]! |= bit));
    if ((covered[j + 1]! & bit) === 0) ((band.area += 1), (covered[j + 1]! |= bit));
  }
};

const supportedTonalArea = (left: TonalBands, right = left): number => {
  let total = 0;
  for (const b of left.values()) total += b.samples;
  if (left !== right) for (const b of right.values()) total += b.samples;
  const isDense = (b: TonalBand) => b.patches / b.samples > (b.samples / total) ** 3 + 0.04;
  const candidates: TonalBand[] = [];
  for (const b of right.values()) if (isDense(b)) candidates.push(b);
  let support = 0;
  for (const a of left.values()) {
    if (!isDense(a)) continue;
    for (const b of candidates) {
      if ((left === right || a.role !== b.role) && Math.abs(a.luma - b.luma) >= 0.035)
        support = Math.max(support, Math.min(a.area, b.area));
    }
  }
  return support;
};

export const tonalArea = (
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  sides?: Uint8Array,
): number => {
  const covered = new Uint8Array(grid.values.length);
  const roles: TonalBands[] = grid.roles.map(() => new Map());
  let gradients = 0;
  for (const r of regions) {
    const start: TonalBands = new Map();
    const end: TonalBands = new Map();
    forEachRect(r.x, r.y, r.width, r.height, grid.width, (x, y, i) => {
      const interior = x + 1 < r.width && y + 1 < r.height;
      recordTonalBand(roles[grid.values[i]!]!, grid, i, interior, covered, 1);
      if (sides?.[i])
        recordTonalBand(sides[i] === 1 ? start : end, grid, i, interior, covered, 2, sides);
    });
    gradients += supportedTonalArea(start, end);
  }
  let within = 0;
  for (const bands of roles) within += supportedTonalArea(bands);
  return Math.max(within, gradients);
};

export const snapshotChartPreGrain = (
  id: string,
  layout: 'box' | 'flat',
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  baseRoleId: number,
  modeFor: (region: TextureRegion) => GrainMode,
): Omit<ChartAuthoringTelemetry, 'tonalArea'> => {
  let visibleTexels = 0;
  let authoredDeltaTexels = 0;
  let aoTexels = 0;
  let protectedTexels = 0;
  const roles = new Set<number>();
  const regionGrainModes: Record<string, GrainMode> = {};
  const faceSymmetry: Record<string, number> = {};
  for (const r of regions) {
    const key: FaceDirection | 'flat' = r.direction ?? 'flat';
    regionGrainModes[key] = modeFor(r);
    let symTotal = 0;
    let symMatched = 0;
    if (r.width > 1) {
      forEachRect(r.x, r.y, Math.floor(r.width / 2), r.height, grid.width, (x, y, leftIdx) => {
        const rightIdx = (r.y + y) * grid.width + r.x + (r.width - 1 - x);
        const lVal = grid.values[leftIdx]!;
        const rVal = grid.values[rightIdx]!;
        if (lVal === 0 && rVal === 0) return;
        symTotal += 1;
        if (lVal === rVal && grid.tones[leftIdx] === grid.tones[rightIdx]) symMatched += 1;
      });
    }
    faceSymmetry[key] = symTotal === 0 ? 1 : symMatched / symTotal;
    forEachRect(r.x, r.y, r.width, r.height, grid.width, (_x, _y, idx) => {
      const role = grid.values[idx]!;
      if (role === 0) return;
      visibleTexels += 1;
      roles.add(role);
      const hasAo = grid.ao[idx]! > 0;
      if (hasAo) aoTexels += 1;
      if (grid.fixed[idx] !== 0) protectedTexels += 1;
      if (role !== baseRoleId || hasAo) authoredDeltaTexels += 1;
    });
  }
  return {
    id,
    layout,
    visibleTexels,
    authoredDeltaTexels,
    aoTexels,
    protectedTexels,
    distinctRoles: roles.size,
    regionGrainModes,
    faceSymmetry,
  };
};
