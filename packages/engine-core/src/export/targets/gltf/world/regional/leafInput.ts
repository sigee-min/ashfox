/**
 * Turns planned tiles into what a finest tile is built from. A planned tile is kept only as its
 * slice; a leaf is cut from its own slice and the eight around it, with a fixed padding.
 */
import type { CardinalDir } from '../../../../../compiler/world/access';
import type { PlacedObject } from '../../../../../compiler/world/regional';
import type { PlacedStructure, RegionalTile } from '../../../../../compiler/world/regional';
import { columnAt, copyRun, createColumns, turned } from './columns';
import { FULL } from './spans';
import { COLUMN_FLAG, NO_WATER } from './types';
import type { Columns, Decoration, LeafInput, Placement, RegionalContext } from './types';

/** Columns around a tile that the baked data of the tile reads. */
const LEAF_PAD = 16;

export interface TileSlice {
  readonly tx: number;
  readonly tz: number;
  readonly columns: Columns;
  readonly placements: readonly Placement[];
  readonly decorations: readonly Decoration[];
  /** Ids of neighbours' structures and props that reach into this tile. */
  readonly references: readonly string[];
  /** A tile beyond the bounds, which carries its mesh only. */
  readonly bare?: boolean;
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
  const solid = context.solids.get(object.packId)!;
  const turn = ((turnOf(object.facing) + 4 - solid.forward) % 4) as Placement['turn'];
  // A floating thing has all of itself in the footprint, anything else what stands on the ground.
  const { pivot, middle } = solid;
  const off = object.waterline ? [pivot[0] - middle[0], pivot[1] - middle[1]] : [0, 0];
  const [x, z] = turned(off[0]!, off[1]!, turn);
  return {
    id: object.id,
    packId: object.packId,
    kind: object.kind,
    anchor: [(minX + maxX + 1) / 2 + x, (minZ + maxZ + 1) / 2 + z],
    pivot,
    turn,
    y: object.origin.y,
    heightTicks: object.heightTicks,
    minX,
    minZ,
    maxX,
    maxZ,
  };
};

/** Every column takes the skin, soil and rock the plan gives it. */
const skin = (columns: Columns, tile: RegionalTile, context: RegionalContext): void => {
  const { skins, soil, rock } = context.ground;
  const planned = tile.columns;
  for (let at = 0; at < columns.ground.length; at += 1) {
    const top = skins[planned.surface[at]!]![planned.layer[at]!]!;
    columns.surface[at] = top.top;
    columns.lip[at] = top.side;
    columns.soil[at] = skins[soil]![planned.soil[at]!]!.side;
    columns.rock[at] = skins[rock]![planned.rock[at]!]!.side;
  }
};

/** Constructed cells: what counts as street or walk further up, and the decks of bridges. */
const build = (columns: Columns, tile: RegionalTile, context: RegionalContext): void => {
  const { minX, minZ } = tile.terrain;
  const { skins, ids } = context.ground;
  // A foundation shows from the top edge of its column; a quay face may take over below that.
  for (const cell of tile.contacts) {
    if (!cell.face) continue;
    const at = columnAt(columns, cell.x - minX, cell.z - minZ);
    const side = skins[ids.indexOf(cell.face.paving)]![cell.face.material]!.side;
    columns.lip[at] = side;
    columns.soil[at] = side;
    columns.rock[at] = side;
  }
  for (const cell of tile.ground) {
    const at = columnAt(columns, cell.x - minX, cell.z - minZ);
    if (cell.face) {
      const side = skins[ids.indexOf(cell.face.paving)]![cell.face.material]!.side;
      columns.soil[at] = side;
      columns.rock[at] = side;
    }
    if (cell.surface !== 'bridge') {
      const way = ['street', 'plaza', 'crossing', 'junction', 'walk'].includes(cell.surface)
        ? COLUMN_FLAG.way
        : 0;
      columns.flags[at] = columns.flags[at]! | COLUMN_FLAG.paved | way;
      continue;
    }
    const paved = cell.paving === undefined ? undefined : skins[ids.indexOf(cell.paving)];
    columns.flags[at] = columns.flags[at]! | COLUMN_FLAG.bridge;
    columns.cover[at] = FULL;
    columns.spans[at] = [{ low: cell.y - 2, high: cell.y, share: FULL }];
    columns.base[at] = cell.y - 2;
    columns.top[at] = cell.y;
    columns.roof[at] = paved?.[cell.material!]!.top ?? context.layers.bridge;
    columns.wall[at] = paved?.[cell.material!]!.side ?? context.layers.bridge;
  }
};

export const sliceOf = (tile: RegionalTile, context: RegionalContext): TileSlice => {
  const { tileBlocks, waterKind, waterLevelTicks } = tile.terrain;
  const columns = createColumns(tileBlocks, 0);
  for (let at = 0; at < columns.ground.length; at += 1) {
    const height = tile.heights[at]!;
    if (height < context.floorTick) {
      throw new Error(`Ground at tick ${height} is below the floor tick ${context.floorTick}.`);
    }
    columns.ground[at] = height;
    if (!(waterKind[at]! > 0 && waterLevelTicks[at]! > height)) continue;
    columns.water[at] = waterLevelTicks[at]!;
    columns.waterKind[at] = waterKind[at]!;
  }
  skin(columns, tile, context);
  build(columns, tile, context);
  return {
    tx: tile.tile.tx,
    tz: tile.tile.tz,
    columns,
    placements: [
      ...tile.structures.map(structurePlacement),
      ...tile.objects.map((object) => objectPlacement(object, context)),
    ],
    decorations: tile.decorations.map(({ source, cells, turns }) => ({
      packId: context.decorations.get(source)!,
      cells,
      turns,
    })),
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

/** Columns that no slice has filled lie at the floor. */
const emptyPadded = (side: number, floorTick: number): Columns => {
  const columns = createColumns(side, LEAF_PAD);
  columns.ground.fill(floorTick);
  columns.water.fill(NO_WATER);
  return columns;
};

/**
 * The leaf at the centre of `around`, which holds the nine slices row by row, the ring beyond the
 * bounds among them. `flights` are the ids of flocks, which reach over tiles without a column.
 */
export const cutLeaf = (
  around: readonly TileSlice[],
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
    decorations: centre.decorations,
    bare: centre.bare,
  };
};
