import { publishReadonly } from '../../readonlyBuffer';
import type { BlockEdit } from '../../../../library/sdk/spec/gameplay/edits';
import { stateKey } from '../../project/structure/block';
import type { IntVec3 } from '../../project/structure/contract';
import type { StructureGrid, StructureOpeningMeta, StructureProduct } from './contract';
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

/** Committed state is a sparse patch on the immutable source, never an edit log.
 * Only retain the returned patch after the matching simulation commit. */
export function rebuildStructure(
  source: StructureProduct,
  catalog: StructureCatalog,
  committed: ReadonlyMap<number, number>,
  changes: readonly BlockEdit[],
) {
  const { grid: base, customModels, blockSettings } = source;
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
  if (!patch.size) return { patch, product: source };
  const voxels = Int32Array.from(base.voxels);
  const openings = [...base.openings];
  for (const [at, state] of patch) {
    if (!Number.isInteger(at) || at < 0 || at >= voxels.length || !base.states[state])
      throw new Error('Invalid committed cell');
    voxels[at] = state;
    if (state) continue;
    const cell: IntVec3 = [
      at % width,
      Math.floor(at / (width * depth)),
      Math.floor(at / width) % depth,
    ];
    const cut = cutWall(base, cell);
    if (cut && !base.openings.some((o) => cell.every((v, i) => v >= o.from[i]! && v <= o.to[i]!)))
      openings.push(cut);
  }
  const edited = { ...base, voxels: publishReadonly(voxels), openings };
  const grid = { ...edited, ...resolveRoomGeometry(edited, catalog, customModels) };
  const descriptors = grid.states.map(describeBlockState);
  const { lighting } = computeStructureLighting(
    grid,
    descriptors,
    collectEmissiveAliases(customModels),
  );
  const bakedMesh = buildStructureBakedMesh(
    { id: source.id, surfaces: source.surfaces },
    grid,
    lighting,
    customModels,
    { descriptors, blockSettings },
  );
  return { patch, product: { ...source, grid, lighting, bakedMesh } };
}
