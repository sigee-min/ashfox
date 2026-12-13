import type { WorldSourceUnit, WorldCaveSpec } from '../../project/world/contract';
import { chunkLodSteps, subResolution, WORLD_MAX_CUT_CELLS } from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import type {
  WorldCaveChamber,
  WorldCaveSegment,
  WorldCompiledCave,
  WorldCompiledSettlement,
  WorldPlacementBasement,
} from './contract';
import { radiusBounds as around, type WorldXzBounds } from './spatialBins';

export const includeBounds = (a: WorldXzBounds, b: WorldXzBounds): WorldXzBounds => ({
  minX: Math.min(a.minX, b.minX),
  maxX: Math.max(a.maxX, b.maxX),
  minZ: Math.min(a.minZ, b.minZ),
  maxZ: Math.max(a.maxZ, b.maxZ),
});

export const conservativeAround = (x: number, z: number, rx: number, rz = rx): WorldXzBounds => {
  const slack = Number.EPSILON * 4 * Math.max(1, Math.abs(x), Math.abs(z), rx, rz);
  return around(x, z, rx + slack, rz + slack);
};

export const cutPadding = (stepM: number) => (stepM > 1 ? stepM * 0.35 : 0);
export const chamberBounds = (ch: WorldCaveChamber) =>
  conservativeAround(ch.center[0], ch.center[2], ch.rx, ch.rz);
export const segmentBounds = (a: WorldCaveSegment, b: WorldCaveSegment) => {
  const radius = Math.max(0.5, a.radius, b.radius);
  return includeBounds(
    conservativeAround(a.center[0], a.center[2], radius),
    conservativeAround(b.center[0], b.center[2], radius),
  );
};
export const basementFootprint = (volume: WorldPlacementBasement) => {
  const rad = (volume.facingDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const [hx, hz] = volume.halfExtents;
  const rx = Math.abs(cos) * hx + Math.abs(sin) * hz;
  const rz = Math.abs(sin) * hx + Math.abs(cos) * hz;

  return { bounds: conservativeAround(volume.center[0], volume.center[1], rx, rz), cos, sin };
};

interface SampleAxis {
  readonly origin: number;
  readonly step: number;
  readonly count: number;
}

// Collider columns occupy whole metre cells between the two floored edges.
export const colliderAxis = (start: number, span: number): SampleAxis => {
  const origin = Math.floor(start);
  return { origin, step: 1, count: Math.floor(start + span) - origin };
};

export const colliderCenter = (cell: number) => cell + 0.5;

// Charge each clipped cell centre once per cut per output grid, even at identical resolutions.
const coverageGrid = ({ origin, step, count }: SampleAxis, pad: number) => {
  const axis = (lo: number, hi: number) => {
    const first = Math.max(0, Math.ceil((lo - pad - origin) / step - 0.5));
    const last = Math.min(count - 1, Math.floor((hi + pad - origin) / step - 0.5));
    return Math.max(0, last - first + 1);
  };
  return (b: WorldXzBounds) => axis(b.minX, b.maxX) * axis(b.minZ, b.maxZ);
};

export const colliderCoverage = (size: number) => coverageGrid(colliderAxis(-size / 2, size), 0);

export const reserveCutCoverage = (
  source: WorldSourceUnit,
  caves: readonly WorldCompiledCave[],
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  size: number,
  file: string,
) => {
  const { chunkSize, chunkQuads } = source.terrain;
  const centered = (step: number, pad: number) =>
    coverageGrid({ origin: -size / 2, step, count: Math.round(size / step) }, pad);
  const grids = [
    colliderCoverage(size),
    centered(chunkSize / subResolution(chunkQuads), 0),
    ...chunkLodSteps({ size, gridSize, chunkSize }).map((step) => centered(step, cutPadding(step))),
  ];
  let remaining = WORLD_MAX_CUT_CELLS;
  const reserve = (
    bounds: WorldXzBounds,
    owner: Pick<WorldCaveSpec, 'span' | 'name'>,
    path: string,
  ) => {
    for (const count of grids) remaining -= count(bounds);
    if (!(remaining >= 0))
      failWorldBounds(
        path,
        owner.span,
        `at most ${WORLD_MAX_CUT_CELLS} cumulative underground cut cells per world`,
        `${owner.name} exceeds the cut coverage budget`,
      );
  };
  caves.forEach((cave, index) => {
    const spec = source.caves[index]!;
    let prev: WorldCaveSegment | undefined;
    for (const segment of cave.segments) {
      if (prev && !segment.breakBefore) reserve(segmentBounds(prev, segment), spec, spec.file);
      prev = segment;
    }
    for (const chamber of cave.chambers) reserve(chamberBounds(chamber), spec, spec.file);
  });
  reserveBasements(source, settlements, file, reserve);
};

const reserveBasements = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  file: string,
  reserve: (
    bounds: WorldXzBounds,
    owner: Pick<WorldCaveSpec, 'span' | 'name'>,
    path: string,
  ) => void,
) => {
  if (!settlements.length) return;
  const owners = new Map(source.settlements.map((s) => [s.name, s]));
  for (const settlement of settlements) {
    const owner = owners.get(settlement.name);
    if (!owner) continue;
    for (const placement of settlement.placements) {
      for (const volume of placement.subterraneanVolumes ?? [])
        reserve(basementFootprint(volume).bounds, owner, file);
    }
  }
};
