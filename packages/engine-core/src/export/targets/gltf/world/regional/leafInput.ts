/**
 * Turns planned tiles into what a finest tile is built from. A planned tile is kept only as its
 * slice; a leaf is cut from its own slice and the eight around it, with a fixed padding.
 */
import type { CardinalDir } from '../../../../../compiler/world/access';
import type { GroundCell, PlacedObject } from '../../../../../compiler/world/regional';
import type { PlacedStructure, RegionalTile } from '../../../../../compiler/world/regional';
import { columnAt, copyRun, createColumns } from './columns';
import { COLUMN_FLAG, NO_WATER } from './types';
import type { Columns, LeafInput, Placement, RegionalContext, RegionalLayers } from './types';

/** Columns around a tile that the baked data of the tile reads. */
const LEAF_PAD = 16;

const WATER_OCEAN = 3;

export interface TileSlice {
  readonly tx: number;
  readonly tz: number;
  readonly columns: Columns;
  readonly placements: readonly Placement[];
  /** Ids of neighbours' structures and props that reach into this tile. */
  readonly references: readonly string[];
}

const turnOf = ({ dx, dz }: CardinalDir): Placement['turn'] =>
  dz > 0 ? 0 : dx > 0 ? 1 : dz < 0 ? 2 : 3;

const structurePlacement = (structure: PlacedStructure): Placement => ({
  id: structure.id,
  packId: structure.packId,
  kind: 'structure',
  anchor: [structure.origin.x + 0.5, structure.origin.z + 0.5],
  pivot: [0.5, 0.5],
  turn: structure.rotation,
  y: structure.origin.y,
  heightTicks: structure.topTick - structure.origin.y,
  ...structure.footprint,
});

const objectPlacement = (object: PlacedObject, context: RegionalContext): Placement => {
  const { minX, minZ, maxX, maxZ } = object.footprint;
  return {
    id: object.id,
    packId: object.packId,
    kind: object.kind,
    anchor: [(minX + maxX + 1) / 2, (minZ + maxZ + 1) / 2],
    pivot: context.solids.get(object.packId)!.pivot,
    turn: turnOf(object.facing),
    y: object.origin.y,
    heightTicks: object.heightTicks,
    minX,
    minZ,
    maxX,
    maxZ,
  };
};

const groundLayer = (cell: GroundCell, layers: RegionalLayers): number => {
  const paved = cell.paving === undefined ? undefined : layers.paving[cell.paving];
  if (paved) return paved[cell.material!]!;
  return cell.surface === 'walk' ? layers.walk : layers.road;
};

const pave = (columns: Columns, tile: RegionalTile, layers: RegionalLayers): void => {
  const { minX, minZ } = tile.terrain;
  for (const cell of tile.ground) {
    const at = columnAt(columns, cell.x - minX, cell.z - minZ);
    if (cell.surface === 'bridge') {
      columns.flags[at] = columns.flags[at]! | COLUMN_FLAG.bridge;
      columns.cover[at] = 255;
      columns.base[at] = cell.y - 2;
      columns.top[at] = cell.y;
      columns.roof[at] = layers.bridge;
      columns.wall[at] = layers.bridge;
      continue;
    }
    columns.surface[at] = groundLayer(cell, layers);
    const walk = cell.surface === 'walk' ? COLUMN_FLAG.walk : 0;
    columns.flags[at] = columns.flags[at]! | COLUMN_FLAG.paved | walk;
  }
};

export const sliceOf = (tile: RegionalTile, context: RegionalContext): TileSlice => {
  const { tileBlocks, waterKind, waterLevelTicks } = tile.terrain;
  const { layers } = context;
  const columns = createColumns(tileBlocks, 0);
  for (let at = 0; at < columns.ground.length; at += 1) {
    const height = tile.heights[at]!;
    if (height < context.floorTick) {
      throw new Error(`Ground at tick ${height} is below the floor tick ${context.floorTick}.`);
    }
    columns.ground[at] = height;
    const wet = waterKind[at]! > 0 && waterLevelTicks[at]! > height;
    columns.surface[at] = wet ? layers.bed : layers.top;
    if (!wet) continue;
    columns.water[at] = waterLevelTicks[at]!;
    if (waterKind[at] === WATER_OCEAN) columns.flags[at] = COLUMN_FLAG.marine;
  }
  pave(columns, tile, layers);
  return {
    tx: tile.tile.tx,
    tz: tile.tile.tz,
    columns,
    placements: [
      ...tile.structures.map(structurePlacement),
      ...tile.objects.map((object) => objectPlacement(object, context)),
    ],
    references: tile.references,
  };
};

/** Copies the part of a neighbour that lies in the padded square. */
const paste = (into: Columns, slice: TileSlice, dx: number, dz: number): void => {
  const side = into.side;
  const low = -into.pad;
  const high = side + into.pad;
  const fromX = Math.max(low, dx * side);
  const toX = Math.min(high, (dx + 1) * side);
  for (let z = Math.max(low, dz * side); z < Math.min(high, (dz + 1) * side); z += 1) {
    const at = columnAt(slice.columns, fromX - dx * side, z - dz * side);
    copyRun(slice.columns, at, into, columnAt(into, fromX, z), toX - fromX);
  }
};

/** Columns outside the world stay at the floor: nothing there hides or lights anything. */
const emptyPadded = (side: number, floorTick: number): Columns => {
  const columns = createColumns(side, LEAF_PAD);
  columns.ground.fill(floorTick);
  columns.water.fill(NO_WATER);
  return columns;
};

/**
 * The leaf at the centre of `around`, which holds the nine slices row by row and null outside the
 * world. `flights` are the ids of flocks, which reach over tiles without a column.
 */
export const cutLeaf = (
  around: readonly (TileSlice | null)[],
  context: RegionalContext,
  flights: ReadonlySet<string>,
): LeafInput => {
  const centre = around[4]!;
  const side = centre.columns.side;
  const columns = emptyPadded(side, context.floorTick);
  const originX = centre.tx * side;
  const originZ = centre.tz * side;
  const placements: Placement[] = [];
  const known = new Set<string>();
  around.forEach((slice, index) => {
    if (!slice) return;
    paste(columns, slice, (index % 3) - 1, Math.floor(index / 3) - 1);
    for (const placement of slice.placements) {
      known.add(placement.id);
      const near =
        placement.maxX >= originX - LEAF_PAD &&
        placement.minX < originX + side + LEAF_PAD &&
        placement.maxZ >= originZ - LEAF_PAD &&
        placement.minZ < originZ + side + LEAF_PAD;
      if (near) placements.push(placement);
    }
  });
  const missing = centre.references.find((id) => !known.has(id) && !flights.has(id));
  if (missing) throw new Error(`"${missing}" reaches into a tile from beyond its neighbours.`);
  return {
    tx: centre.tx,
    tz: centre.tz,
    columns,
    placements: placements.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    owned: centre.placements.map((placement) => placement.id),
  };
};
