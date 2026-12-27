import type { TextureAsset } from '../../model/texture';
import type { BlockEdit } from '../../../../library/sdk/spec/gameplay/edits';
import { stateKey } from '../../project/structure/block';
import type { IntVec3 } from '../../project/structure/contract';
import type {
  StructureGrid,
  StructureOpeningMeta,
  StructureProduct,
  RoomOpeningRecord,
} from './contract';
import { shellLayout } from './interior/occupancy';
import { buildInteriorShell } from './interior/shell';
import { roomGrid } from './interior/roomGrid';
import { resolveRoomGeometry } from './interior/roomRecords';
import { buildStructureBakedMesh } from './mesh/greedyMesh';
import { collectEmissiveAliases, computeStructureLighting } from './mesh/lighting';
import { describeBlockState, type StructureCatalog } from './tiles';

/** Place the authored state back verbatim, including stair orientation. Other
 * materials must name a state available in the source palette. */
function editState(grid: StructureGrid, at: number, edit: BlockEdit, current: number) {
  if (grid.leafCells?.[at] || grid.customTags[at]) throw new Error('Occupied by a bound object');
  const matches = (i: number) => i > 0 && stateKey(grid.states[i]!) === edit.material;
  if (edit.action === 'break' && matches(current)) return 0;
  if (edit.action === 'place' && current <= 0) {
    const original = grid.voxels[at]!;
    if (matches(original)) return original;
    const index = grid.states.findIndex((_, i) => matches(i));
    if (index > 0) return index;
  }
  throw new Error('Invalid material transition');
}

/** Feed new wall cuts through the ordinary opening builder. It also clips shared
 * walls, mirrors the aperture into its peer and checks the reveal for blockers. */
function cutWall(grid: StructureGrid, cell: IntVec3): StructureOpeningMeta | undefined {
  const [x, y, z] = cell;
  for (const { name, from: f, to: t } of grid.rooms) {
    if (y <= f[1] || y >= t[1] || x < f[0] || x > t[0] || z < f[2] || z > t[2]) continue;
    const wall =
      x === f[0]
        ? 'west'
        : x === t[0]
          ? 'east'
          : z === f[2]
            ? 'north'
            : z === t[2]
              ? 'south'
              : undefined;
    if (wall) return { room: name, kind: 'arch', wall, from: cell, to: cell };
  }
}

// An exterior opening above the clear room exists only when the entire
// column is open. A missing eave or a second roof layer is not a skylight.
function roofCuts(grid: StructureGrid, patch: ReadonlyMap<number, number>) {
  const [width, height, depth] = grid.size;
  const { holds } = roomGrid(grid);
  return grid.roomRecords!.map((room) => {
    const [left, , front, right, y, back] = room.clear;
    const cuts = new Map<string, RoomOpeningRecord>();
    for (const [at, state] of patch) {
      const x = at % width,
        z = Math.floor(at / width) % depth;
      if (
        state ||
        x * 16 < left ||
        x * 16 >= right ||
        z * 16 < front ||
        z * 16 >= back ||
        Math.floor(at / (width * depth)) * 16 < y
      )
        continue;
      let h = y / 16;
      while (h < height && !holds(x, h, z)) h++;
      if (h !== height) continue;
      const id = 'roof_' + x + '_' + z;
      cuts.set(id, {
        id,
        kind: 'arch',
        side: 'up',
        outward: [0, 1, 0],
        rect: [x * 16, y, z * 16, x * 16 + 16, y + 16, z * 16 + 16],
        clearArea: 256,
        revealSplit: 0.5,
        beyond: 'exterior',
        transmits: true,
        blockers: [],
      });
    }
    return cuts.size ? { ...room, openings: [...room.openings, ...cuts.values()] } : room;
  });
}

function editedInteriors(
  edited: StructureGrid,
  catalog: StructureCatalog,
  cells: readonly IntVec3[],
) {
  const physics = roomGrid(edited);
  return edited.interiors?.map((room) => {
    const { input, ir } = room;
    // Wall backings and floor/ceiling supports include the shared boundary.
    if (
      !cells.some((cell) =>
        cell.every((n, axis) => n >= input.bounds_from[axis]! && n <= input.bounds_to[axis]!),
      )
    )
      return room;
    const shape = edited.rooms.find((r) => r.name === input.room_id)?.shape;
    const layout = shellLayout(input, shape);
    const shell = buildInteriorShell(catalog, input, layout, [], physics);
    const original = new Map(ir.boxes.slice(0, room.shellBoxCount).map((box) => [box.id, box]));
    const boxes = shell.boxes.map((box) => {
      const old = original.get(box.id);
      return old && JSON.stringify(box) === JSON.stringify(old) ? old : box;
    });
    if (boxes.length === room.shellBoxCount && boxes.every((box, i) => box === ir.boxes[i]))
      return room;
    boxes.push(...ir.boxes.slice(room.shellBoxCount));
    return { ...room, shellBoxCount: shell.boxes.length, ir: { ...ir, boxes } };
  });
}

// The committed patch owns one product. A copied patch or a restored save
// has no entry and rebuilds all affected shells from the authored grid.
const editedProducts = new WeakMap<ReadonlyMap<number, number>, StructureProduct>();
const editTextures = new WeakMap<StructureProduct, Map<string, TextureAsset>>();

function applyChanges(
  base: StructureGrid,
  committed: ReadonlyMap<number, number>,
  changes: readonly BlockEdit[],
) {
  const [width, height, depth] = base.size;
  const patch = new Map(committed);
  const seen = new Set<number>();
  for (const edit of changes) {
    const [x, y, z] = edit.cell;
    if (
      !edit.cell.every(Number.isInteger) ||
      x < 0 ||
      y < 0 ||
      z < 0 ||
      x >= width ||
      y >= height ||
      z >= depth
    )
      throw new Error('Outside placement');
    const at = (y * depth + z) * width + x;
    if (seen.has(at)) throw new Error('Duplicate edit');
    seen.add(at);
    const original = base.voxels[at]!;
    const state = editState(base, at, edit, patch.get(at) ?? original);
    if (state === Math.max(0, original)) patch.delete(at);
    else patch.set(at, state);
  }
  return patch;
}

/** Committed state is a sparse patch on the immutable source, never an edit log.
 * Only retain the returned patch after the matching simulation commit. */
export function rebuildStructure(
  source: StructureProduct,
  catalog: StructureCatalog,
  committed: ReadonlyMap<number, number>,
  changes: readonly BlockEdit[],
) {
  const { grid: base, customModels, blockSettings } = source;
  const [width, , depth] = base.size;
  const patch = applyChanges(base, committed, changes);
  if (!patch.size) return { patch, product: source };
  // Only patched indices are own properties. Other numeric reads go to
  // the immutable authored buffer, never through a chain of revisions.
  const voxels: ArrayLike<number> = Object.create(base.voxels, {
    length: { value: base.voxels.length },
    [Symbol.iterator]: { value: Array.prototype.values },
  });
  const previous = editedProducts.get(committed);
  const cells = previous ? changes.map((edit) => edit.cell) : [];
  const cuts: StructureOpeningMeta[] = [];
  for (const [at, state] of patch) {
    if (!Number.isInteger(at) || at < 0 || at >= voxels.length || !base.states[state])
      throw new Error('Invalid committed cell');
    Object.defineProperty(voxels, at, { value: state });
    const cell: IntVec3 = [
      at % width,
      Math.floor(at / (width * depth)),
      Math.floor(at / width) % depth,
    ];
    if (!previous) cells.push(cell);
    if (state) continue;
    const cut = cutWall(base, cell);
    if (cut && !base.openings.some((o) => cell.every((v, i) => v >= o.from[i]! && v <= o.to[i]!)))
      cuts.push(cut);
  }
  const edited = {
    ...base,
    interiors: previous?.grid.interiors ?? base.interiors,
    voxels: Object.freeze(voxels),
  };
  const resolved = {
    ...edited,
    interiors: editedInteriors(edited, catalog, cells),
    ...resolveRoomGeometry(edited, catalog, customModels, cuts, cells, previous?.grid ?? base),
  };
  const grid = { ...resolved, roomRecords: roofCuts(resolved, patch) };
  const descriptors = grid.states.map(describeBlockState);
  const { lighting } = computeStructureLighting(
    grid,
    descriptors,
    collectEmissiveAliases(customModels),
  );
  const tileTextureCache = editTextures.get(source) ?? new Map<string, TextureAsset>();
  editTextures.set(source, tileTextureCache);
  const bakedMesh = buildStructureBakedMesh(
    { id: source.id, surfaces: source.surfaces },
    grid,
    lighting,
    customModels,
    { descriptors, blockSettings, tileTextureCache, baseGrid: previous?.grid ?? base },
  );
  const product = { ...source, grid, lighting, bakedMesh };
  editedProducts.set(patch, product);
  return { patch, product };
}
