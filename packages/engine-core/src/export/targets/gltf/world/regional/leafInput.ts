/**
 * Turns planned tiles into what a finest tile is built from. A planned tile is kept only as its
 * slice; a leaf is cut from its own slice and the eight around it, with a fixed padding.
 */
import { REGIONAL_LEAF_PAD as LEAF_PAD } from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import type { CardinalDir } from '../../../../../compiler/world/access';
import type { PlacedObject } from '../../../../../compiler/world/regional';
import type {
  GroundChoice,
  PlacedStructure,
  RegionalTile,
} from '../../../../../compiler/world/regional';
import { columnAt, copyRun, createColumns, packColumns, turned } from './columns';
import { isWay } from './way';
import { FULL } from './spans';
import { COLUMN_FLAG } from './types';
import type {
  Columns,
  Decoration,
  PackedColumns,
  LeafInput,
  Placement,
  RegionalContext,
} from './types';

export interface TileSlice {
  readonly plants?: LeafInput['plants'];
  readonly columns: Columns;
  readonly placements: readonly Placement[];
  readonly decorations: readonly Decoration[];
  readonly owned: readonly string[];
  /** A tile beyond the bounds, which carries its mesh only. */
  readonly bare?: boolean;
}

const turnOf = ({ dx, dz }: CardinalDir): Placement['turn'] =>
  dz > 0 ? 0 : dx > 0 ? 1 : dz < 0 ? 2 : 3;

function supportOf({ binding }: PlacedStructure | PlacedObject): Placement['support'] {
  if (binding.mode === 'floating') return { mode: 'floating' };
  return {
    mode: 'contact',
    cells: binding.contacts.map(({ owner, x, y, z }) => [owner ?? '', x, y, z]),
  };
}

const structurePlacement = (structure: PlacedStructure): Placement => ({
  id: structure.id,
  support: supportOf(structure),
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
  if (object.kind === 'block') throw new Error('A terrain block cannot have a model placement');
  const solid = context.solids.get(object.packId)!;
  const turn = ((turnOf(object.facing) + 4 - solid.forward) % 4) as Placement['turn'];
  // A floating thing has all of itself in the footprint, anything else what stands on the ground.
  const { pivot, middle } = solid;
  const off = object.waterline ? [pivot[0] - middle[0], pivot[1] - middle[1]] : [0, 0];
  const [x, z] = turned(off[0]!, off[1]!, turn);
  return {
    id: object.id,
    support: supportOf(object),
    packId: object.packId,
    kind: object.kind,
    anchor: [object.anchor[0] + x, object.anchor[1] + z],
    cell: object.cell,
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

const skin = (columns: Columns, tile: RegionalTile, context: RegionalContext): void => {
  const { skins, under } = context.ground;
  const planned = tile.columns;
  function layers(choice: GroundChoice) {
    const { surface: surfaceId, soilId: soil, rockId: rock, soilDepth, layer } = choice;
    const top = skins[surfaceId]![layer]!;
    return {
      beds: choice.beds?.map(({ high, rockId, rock }) => ({
        high,
        rockId,
        rock: under[skins[rockId]![rock]!.side]!,
      })),
      surfaceId,
      surface: top.top,
      lip: top.side,
      soilId: soil,
      soil: under[skins[soil]![choice.soil]!.side]!,
      rockId: rock,
      rock: under[skins[rock]![choice.rock]!.side]!,
      soilDepth,
    };
  }
  for (let at = 0; at < columns.ground.length; at++) {
    const skin = layers({
      surface: planned.surface[at]!,
      soilId: planned.soilId[at]!,
      rockId: planned.rockId[at]!,
      soilDepth: planned.soilDepth[at]!,
      role: planned.role[at]!,
      layer: planned.layer[at]!,
      soil: planned.soil[at]!,
      rock: planned.rock[at]!,
    });
    for (const key of [
      'surfaceId',
      'surface',
      'lip',
      'soilId',
      'soil',
      'rockId',
      'rock',
      'soilDepth',
    ] as const)
      columns[key][at] = skin[key];
  }
  for (const [at, row] of planned.strata)
    columns.strata.set(at, {
      layers: new Map([...row].map(([high, choice]) => [high, layers(choice)])),
    });
};

/** Only the floor-connected solid can carry fill. A cellar may remove it entirely. */
function supportedTop(tile: RegionalTile, at: number, floor: number) {
  const runs = tile.solids[at];
  if (!runs) return tile.heights[at]!;
  return runs[0]?.low === floor ? runs[0].high : floor;
}

/** The course a bearing foundation fills, from the terrain up to what holds it. */
const fillFoundation = (
  columns: Columns,
  tile: RegionalTile,
  context: RegionalContext,
  at: number,
  y: number,
  face: NonNullable<RegionalTile['ground'][number]['face']>,
): void => {
  const low = tile.terrain.heights[at]!;
  const high = supportedTop(tile, at, context.floorTick);
  if (high <= low || high > y) return;
  const id = context.ground.ids.indexOf(face.paving);
  const { skins, under } = context.ground;
  const { top, side } = skins[id]![face.material]!;
  columns.lip[at] = under[columns.lip[at]!]!;
  columns.strata.set(at, { ...columns.strata.get(at), fill: { low, high, id, top, side } });
};

/** Constructed cells: what counts as street or walk further up, and the decks of bridges. */
const build = (columns: Columns, tile: RegionalTile, context: RegionalContext): void => {
  const { minX, minZ } = tile.terrain;
  const { skins, ids, under } = context.ground;
  const facing = (at: number, face: NonNullable<RegionalTile['ground'][number]['face']>) => {
    const id = ids.indexOf(face.paving);
    columns.soilId[at] = id;
    columns.rockId[at] = id;
    const side = skins[id]![face.material]!.side;
    columns.soil[at] = under[side]!;
    columns.rock[at] = under[side]!;
    return side;
  };
  // Bound paving and quay faces take priority over a bearing surface.
  const built = new Set<number>();
  for (const cell of tile.ground) {
    const at = columnAt(columns, cell.x - minX, cell.z - minZ);
    if (cell.face) built.add(at);
    if (cell.surface === 'bridge' || cell.paving === undefined) continue;
    built.add(at);
    columns.soilId[at] = columns.surfaceId[at]!;
    columns.soil[at] = under[columns.lip[at]!]!;
  }
  for (const cell of tile.contacts) {
    if (!cell.face) continue;
    const at = columnAt(columns, cell.x - minX, cell.z - minZ);
    const low = tile.terrain.heights[at]!;
    if (!cell.bearing || low >= cell.y || built.has(at)) {
      columns.lip[at] = facing(at, cell.face);
      continue;
    }
    fillFoundation(columns, tile, context, at, cell.y, cell.face);
  }
  for (const cell of tile.ground) {
    const at = columnAt(columns, cell.x - minX, cell.z - minZ);
    if (cell.face) facing(at, cell.face);
    if (cell.surface !== 'bridge') {
      const way = isWay(cell.surface) ? COLUMN_FLAG.way : 0;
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
  const { tileBlocks } = tile.terrain;
  const columns = createColumns(tileBlocks, 0);
  for (let at = 0; at < columns.ground.length; at += 1) {
    const height = tile.heights[at]!;
    if (height < context.floorTick) {
      throw new Error(`Ground at tick ${height} is below the floor tick ${context.floorTick}.`);
    }
    if (height > 32767 || height < -32767)
      throw new RangeError('Terrain support exceeds the mesh tick range');
    if (tile.solids[at]) columns.solids[at] = tile.solids[at]!;
    columns.ground[at] = height;
    if (tile.media[at]) columns.media[at] = tile.media[at];
  }
  skin(columns, tile, context);
  build(columns, tile, context);
  const plants: [string, number, number, number][] = [];
  const objects = tile.objects.filter((o) => o.kind !== 'block');
  for (const { kind, packId, origin } of tile.objects)
    if (kind === 'block') plants.push([packId, origin.x, origin.y / 2, origin.z]);
  const decorations: Decoration[] = [];
  for (const { source, block, cells, turns } of tile.decorations) {
    if (source !== undefined)
      decorations.push({ packId: context.decorations.get(source)!, cells, turns });
    else
      for (const i of cells)
        plants.push([
          block,
          tile.terrain.minX + (i % tileBlocks),
          tile.heights[i]! / 2,
          tile.terrain.minZ + Math.floor(i / tileBlocks),
        ]);
  }
  return {
    columns,
    plants,
    owned: [...tile.structures, ...objects].map((item) => item.id),
    placements: [
      ...tile.structures.map(structurePlacement),
      ...tile.references
        .filter((item) => 'lot' in item || item.kind !== 'block')
        .map((item) => ('lot' in item ? structurePlacement(item) : objectPlacement(item, context))),
      ...objects.map((object) => objectPlacement(object, context)),
    ],
    decorations,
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
  return columns;
};

/**
 * The requested tile locates both the terrain and its placements. Cached slices supply only
 * content for the centre and its eight neighbours.
 */
export const cutLeaf = (
  [tx, tz]: readonly [number, number],
  read: (tx: number, tz: number) => TileSlice,
  context: RegionalContext,
): LeafInput<PackedColumns> => {
  const centre = read(tx, tz);
  const side = centre.columns.side;
  const columns = emptyPadded(side, context.floorTick);
  const originX = tx * side;
  const originZ = tz * side;
  const placements: Placement[] = [];
  const known = new Set<string>();
  for (let at = 0; at < 9; at += 1) {
    const dx = (at % 3) - 1;
    const dz = Math.floor(at / 3) - 1;
    const slice = at === 4 ? centre : read(tx + dx, tz + dz);
    paste(columns, slice, dx, dz);
    for (const placement of slice.placements) {
      if (known.has(placement.id)) continue;
      known.add(placement.id);
      const near =
        placement.maxX >= originX - LEAF_PAD &&
        placement.minX < originX + side + LEAF_PAD &&
        placement.maxZ >= originZ - LEAF_PAD &&
        placement.minZ < originZ + side + LEAF_PAD;
      if (near) placements.push(placement);
    }
  }
  return {
    tx,
    tz,
    columns: packColumns(columns, context.floorTick),
    placements: placements.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    owned: centre.owned,
    plants: centre.plants,
    decorations: centre.decorations,
    bare: centre.bare,
  };
};
