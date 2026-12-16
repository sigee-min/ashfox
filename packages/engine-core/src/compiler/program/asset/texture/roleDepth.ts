import { relativeLuminance } from '../../../../textures/oklch';
import type { PaintGrid, TextureRegion } from './raster';

interface Band {
  role: number;
  luma: number;
  samples: number;
  patches: number;
  area: number;
}

type Bands = Map<number, Band>;

function record(
  bands: Bands,
  grid: PaintGrid,
  i: number,
  interior: boolean,
  covered: Uint8Array,
  sides?: Uint8Array,
): void {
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
  band.samples++;
  const area = interior ? patch(grid, i, covered, sides) : null;
  if (area !== null) {
    band.patches++;
    band.area += area;
  }
}

// Under independent assignment a sample of frequency p has probability p³
// of three matching peers. Compare gradient stops against one face population.
function supportedArea(left: Bands, right = left): number {
  const population = (bands: Bands) => [...bands.values()].reduce((n, b) => n + b.samples, 0);
  const total = population(left) + (left === right ? 0 : population(right));
  const coherent = (b: Band) => b.patches / b.samples > (b.samples / total) ** 3 + 0.04;
  let support = 0;
  const candidates = [...right.values()].filter(coherent);
  for (const a of [...left.values()].filter(coherent)) {
    for (const b of candidates) {
      if ((left === right || a.role !== b.role) && Math.abs(a.luma - b.luma) >= 0.035)
        support = Math.max(support, Math.min(a.area, b.area));
    }
  }
  return support;
}

// Only count texels covered by a matching 2x2 patch inside one UV face.
function patch(grid: PaintGrid, i: number, covered: Uint8Array, sides?: Uint8Array): number | null {
  const indices = [i, i + 1, i + grid.width, i + grid.width + 1];
  for (const j of indices) {
    if (
      grid.values[j] !== grid.values[i] ||
      grid.tones[j] !== grid.tones[i] ||
      sides?.[j] !== sides?.[i]
    )
      return null;
  }
  let area = 0;
  for (const j of indices) {
    if (!covered[j]) area++;
    covered[j] = 1;
  }
  return area;
}

interface Coverage {
  grid: PaintGrid;
  covered: Uint8Array;
  roles: Bands[];
  sides: Uint8Array | undefined;
  gradientCovered: Uint8Array | undefined;
}

function sampleFace(
  { grid, covered, roles, sides, gradientCovered }: Coverage,
  region: TextureRegion,
): number {
  const start: Bands = new Map();
  const end: Bands = new Map();
  const sample = (i: number, interior: boolean) => {
    record(roles[grid.values[i]!]!, grid, i, interior, covered);
    if (gradientCovered && sides?.[i]) {
      record(sides[i] === 1 ? start : end, grid, i, interior, gradientCovered, sides);
    }
  };
  for (let y = 0; y < region.height; y++) {
    for (let x = 0; x < region.width; x++) {
      sample(
        (y + region.y) * grid.width + x + region.x,
        x + 1 < region.width && y + 1 < region.height,
      );
    }
  }
  return supportedArea(start, end);
}

export function tonalArea(
  grid: PaintGrid,
  regions: readonly TextureRegion[],
  sides?: Uint8Array,
): number {
  const covered = new Uint8Array(grid.values.length);
  const gradientCovered = sides && new Uint8Array(grid.values.length);
  const roles: Bands[] = grid.roles.map(() => new Map());
  const coverage = { grid, covered, roles, sides, gradientCovered };
  let gradients = 0;
  for (const region of regions) gradients += sampleFace(coverage, region);
  let within = 0;
  for (const bands of roles.values()) within += supportedArea(bands);
  // A gradient may itself contain tone clusters. Never add overlapping evidence.
  return Math.max(within, gradients);
}
