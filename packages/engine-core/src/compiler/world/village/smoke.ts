import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { IntVec3 } from '../../../project/structure/contract';
import type { PlayableLight } from '../../structure/contract';
import { voxelAt } from '../../structure/gridQuery';
import { structureFrameOffset } from '../../structure/meta/frame';
import type {
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldStructureRef,
} from '../contract';
import { placementWorldPoint } from '../footprint';
import type { WorldSmokeEmitter, WorldStageLevels } from './lifeTypes';

type Grid = NonNullable<WorldStructureRef['grid']>;

/** A compiled building standing in a settlement, with the lights its rooms really hold. */
export interface LitBuilding {
  readonly placement: WorldCompiledPlacement;
  readonly grid: Grid;
  readonly lights: readonly PlayableLight[];
}

const LEVELS: Readonly<Record<WorldSmokeEmitter['kind'], WorldStageLevels>> = {
  hearth: { dawn: 1, noon: 0.4, golden_hour: 0.95, night: 0.8 },
  forge: { dawn: 0.9, noon: 0.75, golden_hour: 1, night: 0.85 },
};
/** Open fires closer than this burn as one. */
const FIRE_SPACING_M = 2;
const OPEN_FIRE_RADIUS_M = 0.35;
/** Height of a chimney's cap slab and collar above its last full block. */
const FLUE_CLEARANCE_M = 0.2;

interface Vent {
  readonly at: Vec3;
  readonly radius: number;
}

const columnTop = (grid: Grid, x: number, z: number): number => {
  let y = grid.size[1] - 1;
  while (y >= 0 && voxelAt(grid, x, y, z) < 1) y -= 1;
  return y;
};

/** Middle and half width of the square stack one chimney cell belongs to. */
const chimneyVent = (grid: Grid, [tx, ty, tz]: IntVec3): Vent => {
  const inStack = (x: number, z: number): boolean => voxelAt(grid, x, ty, z) > 0;
  const span = (dx: number, dz: number): number => {
    let n = 0;
    while (n < 3 && inStack(tx + dx * (n + 1), tz + dz * (n + 1))) n += 1;
    return n;
  };
  const [west, east, north, south] = [span(-1, 0), span(1, 0), span(0, -1), span(0, 1)];
  let top = ty;
  for (let x = tx - west; x <= tx + east; x += 1) {
    for (let z = tz - north; z <= tz + south; z += 1) top = Math.max(top, columnTop(grid, x, z));
  }
  const [ox, oy, oz] = structureFrameOffset(grid);
  return {
    at: [
      tx + (east - west + 1) * 0.5 + ox,
      top + 1 + FLUE_CLEARANCE_M + oy,
      tz + (south - north + 1) * 0.5 + oz,
    ],
    radius: Math.min(west + east + 1, north + south + 1) * 0.35,
  };
};

/** Fires with nothing but sky above them, such as a camp's. */
const openFireVents = (grid: Grid, fires: readonly PlayableLight[]): readonly Vent[] => {
  const [ox, oy, oz] = structureFrameOffset(grid);
  const vents: Vent[] = [];
  for (const { position: at } of fires) {
    const [x, y, z] = [at[0] - ox, at[1] - oy, at[2] - oz].map(Math.floor) as [
      number,
      number,
      number,
    ];
    if (columnTop(grid, x, z) > y) continue;
    if (vents.some((v) => Math.hypot(v.at[0] - at[0], v.at[2] - at[2]) < FIRE_SPACING_M)) continue;
    vents.push({ at: [at[0], at[1] + 0.4, at[2]], radius: OPEN_FIRE_RADIUS_M });
  }
  return vents;
};

/** Smoke of one building: from its chimneys when a fire burns inside, else from open fires. */
const buildingVents = ({ grid, lights }: LitBuilding): readonly Vent[] => {
  const fires = lights.filter((l) => l.kind === 'hearth');
  if (fires.length === 0) return [];
  return grid.chimneyTops?.map((top) => chimneyVent(grid, top)) ?? openFireVents(grid, fires);
};

const roundPoint = (p: Vec3): Vec3 => [round2(p[0]), round2(p[1]), round2(p[2])];

export const collectSmoke = (
  s: WorldCompiledSettlement,
  buildings: readonly LitBuilding[],
): readonly WorldSmokeEmitter[] => {
  const fromBuildings = buildings.flatMap((b): readonly WorldSmokeEmitter[] => {
    const { alias, role } = b.placement;
    const kind = role === 'forge' ? 'forge' : 'hearth';
    return buildingVents(b).map(({ at, radius }, i) => ({
      id: `smoke_${s.name}_${alias}_${i + 1}`,
      settlement: s.name,
      building: alias,
      kind,
      position: roundPoint(placementWorldPoint(b.placement, at)),
      radius: round2(radius),
      levels: LEVELS[kind],
    }));
  });
  const fromSquare = (s.village?.props ?? [])
    .filter((p) => p.kind === 'hearth')
    .map((p): WorldSmokeEmitter => ({
      id: `smoke_${s.name}_${p.id}`,
      settlement: s.name,
      kind: 'hearth',
      position: roundPoint([p.position[0], p.position[1] + 0.9, p.position[2]]),
      radius: OPEN_FIRE_RADIUS_M,
      levels: LEVELS.hearth,
    }));
  return [...fromBuildings, ...fromSquare];
};
