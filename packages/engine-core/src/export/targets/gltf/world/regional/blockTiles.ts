import type {
  BlockCommand,
  BlockEdit,
  BlockProduct,
} from '../../../../../../../library/sdk/spec/gameplay/edits';
import {
  REGIONAL_LEAF_PAD,
  regionalChunkKey,
  regionalTileKey,
  type RegionalEdits,
  type RegionalHeader,
  type RegionalPlacement,
  type RegionalTileRecord,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import { columnAt, sameCover, sameStack, turned } from './columns';
import { digOf } from './context';
import { compileBlockPlacement, type EditablePlacement } from './edits';
import { packTile } from './pack';
import { gridStacks } from './spans';
import { buildParent, buildLeaf, type LeafProducts } from './tile';
import { createVoxelScratch } from '../../../../../lighting/voxelBounce';
import {
  COLUMN_FLAG,
  type ChildTile,
  type LeafInput,
  type Placement,
  type RegionalContext,
  type Solid,
} from './types';
import type { WalkedTile } from './walk';

/** Host-owned build inputs. Keep the four sibling reductions along each editable
 * path to a root. No rendered mesh, pack or copy of the whole world is needed. */
export interface BlockTileSource {
  readonly header: RegionalHeader;
  readonly context: RegionalContext;
  readonly cut: (tile: readonly [number, number]) => LeafInput;
  readonly layersFor: EditablePlacement['layersFor'];
}
export interface BlockReduction extends ChildTile {
  readonly placements: readonly Placement[];
}
interface GroundPatch {
  readonly x: number;
  readonly z: number;
  readonly height: number;
  readonly top: number;
  readonly side: number;
}
interface InstancePatch {
  readonly slot: number;
  readonly solid: Solid;
  readonly patch: ReadonlyMap<number, number>;
}
export interface BlockStateSnapshot {
  readonly ground: ReadonlyMap<string, GroundPatch>;
  readonly instances: ReadonlyMap<string, InstancePatch>;
  readonly children: ReadonlyMap<string, BlockReduction>;
}

function changeGround(
  input: LeafInput,
  context: RegionalContext,
  edit: BlockEdit,
  previous?: GroundPatch,
): GroundPatch {
  const { columns, tx, tz } = input;
  const [x, y, z] = edit.cell;
  const i = columnAt(columns, x - tx * columns.side, z - tz * columns.side);
  const before = previous?.height ?? columns.ground[i]!;
  const material = context.ground.ids.indexOf(edit.material);
  const skins = context.ground.skins[material];
  const removing = edit.action === 'break';
  if (
    !skins?.length ||
    columns.flags[i]! & COLUMN_FLAG.bridge ||
    Math.floor(before / 2) !== y + Number(removing)
  )
    throw new Error('Invalid terrain edit');
  const height = before + (removing ? -2 : 2);
  if (height <= context.floorTick || height > 32767) throw new Error('Outside vertical bounds');
  const old = previous?.top ?? columns.surface[i]!;
  if (removing && !skins.some((s) => s.top === old)) throw new Error('Wrong terrain material');
  const original = columns.surface[i]!;
  const skin = skins.find((s) => s.top === original) ?? skins[0]!;
  return { x, z, height, top: skin.top, side: skin.side };
}

function editedLeaf(input: LeafInput, state: BlockStateSnapshot) {
  const { columns, tx, tz } = input;
  const { side, pad } = columns;
  for (const item of state.ground.values()) {
    const x = item.x - tx * side,
      z = item.z - tz * side;
    if (x < -pad || z < -pad || x >= side + pad || z >= side + pad) continue;
    const i = columnAt(columns, x, z);
    columns.ground[i] = item.height;
    columns.surface[i] = item.top;
    columns.lip[i] = item.side;
  }
  const placements = input.placements.map((p) =>
    state.instances.has(p.id) ? { ...p, packId: 'edit/' + p.id } : p,
  );
  return { ...input, placements };
}

function placementsChanged(
  placements: readonly Placement[],
  state: BlockStateSnapshot,
  previous: BlockStateSnapshot,
) {
  return placements.some(({ id }) => state.instances.get(id) !== previous.instances.get(id));
}

function editContext(source: BlockTileSource, state: BlockStateSnapshot) {
  const solids = new Map(source.context.solids);
  const numbers = new Map(source.header.archetypes.map((a, i) => [a.id, i]));
  for (const [id, instance] of state.instances) {
    solids.set('edit/' + id, instance.solid);
    numbers.set('edit/' + id, instance.slot);
  }
  const context = { ...source.context, solids };
  const archetypeOf = (id: string) => {
    const n = numbers.get(id);
    if (n === undefined) throw new Error('Missing regional archetype');
    return n;
  };
  return { context, archetypeOf };
}

// A missing end wall can expose an entire lane in the coarse cover.
// Include its owner if no edited or anchor column already reaches that leaf.
function includeCover(
  columns: [number, number][],
  side: number,
  p: RegionalPlacement,
  before: Solid,
  after: Solid,
) {
  const width = after.size[0];
  after.stacks.forEach((stack, i) => {
    if (sameStack(stack, before.stacks[i]!)) return;
    const [u, v] = turned(i % width, Math.floor(i / width), p.turn);
    const x = Math.floor(p.x) + u,
      z = Math.floor(p.z) + v;
    const near = (cell: number, edit: number) => {
      const origin = Math.floor(cell / side) * side;
      return edit >= origin - REGIONAL_LEAF_PAD && edit < origin + side + REGIONAL_LEAF_PAD;
    };
    if (!columns.some(([a, b]) => near(x, a) && near(z, b))) columns.push([x, z]);
  });
}

function parentMesh(tiles: RegionalEdits, record: RegionalTileRecord, previousTile?: ChildTile) {
  return (columns: ChildTile['columns']) => {
    if (!previousTile || !sameCover(previousTile.columns, columns)) return;
    const data = tiles.payload(regionalChunkKey(tiles.revision.world, record));
    const mesh = record.sections.mesh!;
    if (data)
      return {
        glb: data.subarray(mesh.offset, mesh.offset + mesh.length),
        triangles: record.triangles,
        terrainLayers: record.terrainLayers ?? [],
        closing: record.closing,
      };
  };
}

// Keep the current products and one undo candidate for the last footprint.
// The weak key belongs to the publication, so cancellation cannot change the base.
interface LeafEntry {
  readonly inputs: string;
  readonly products: LeafProducts;
}
type LeafCache = Map<string, { current: LeafEntry; undo?: LeafEntry }>;
const recentLeaves = new WeakMap<BlockStateSnapshot['children'], LeafCache>();

function leafInputs(input: LeafInput, state: BlockStateSnapshot) {
  const { side, pad } = input.columns;
  const near = (n: number, tile: number) => n >= tile * side - pad && n < (tile + 1) * side + pad;
  const ground = [...state.ground.values()].filter(
    ({ x, z }) => near(x, input.tx) && near(z, input.tz),
  );
  const patches = input.placements.map(({ id }) =>
    Array.from(state.instances.get(id)?.patch ?? []),
  );
  return JSON.stringify([ground, patches]);
}

function editLeaves(
  state: BlockStateSnapshot,
  children: BlockStateSnapshot['children'],
  context: RegionalContext,
  edits: readonly BlockEdit[],
) {
  const retained: LeafCache = new Map();
  recentLeaves.set(children, retained);
  const prior = recentLeaves.get(state.children);
  const scratch = createVoxelScratch(65535);
  return (key: string, input: LeafInput) => {
    const { side, pad } = input.columns;
    const changed = edits.flatMap(({ cell: [wx, , wz] }) => {
      const dx = wx - input.tx * side,
        dz = wz - input.tz * side;
      return dx >= -pad && dx < side + pad && dz >= -pad && dz < side + pad
        ? [columnAt(input.columns, dx, dz)]
        : [];
    });
    const old = prior?.get(key);
    const inputs = leafInputs(input, state);
    const hit = [old?.current, old?.undo].find((entry) => entry?.inputs === inputs);
    // An isolated column reaches at most four padded leaves.
    const retain = (products: LeafProducts) => {
      if (retained.size < 4)
        retained.set(key, {
          current: { inputs, products },
          undo: hit === old?.current ? old?.undo : old?.current,
        });
    };
    if (hit) {
      retain(hit.products);
      return hit.products.built;
    }
    return buildLeaf(input, context, scratch, { changed, previous: old?.current.products, retain });
  };
}

function buildChange(
  source: BlockTileSource,
  state: BlockStateSnapshot,
  tiles: RegionalEdits,
  keys: string[],
  edits: readonly BlockEdit[],
  previous: BlockStateSnapshot,
) {
  const { context, archetypeOf } = editContext(source, state);
  const children = new Map(state.children);
  const leaf = editLeaves(state, children, context, edits);
  const rows = keys.map((key) => tiles.tile(key)!).sort((a, b) => a.level - b.level);
  const changed = new Set<string>();
  const packs = rows.map((record) => {
    const { level, x, z, wayEdgeErrorBlocks, neighbours, children: mask } = record;
    const key = regionalTileKey(level, x, z);
    if (level && !changed.has(key)) return { record, file: { bytes: new Uint8Array() } };
    let tile: WalkedTile;
    if (!level) {
      const input = editedLeaf(source.cut([x, z]), state);
      const owned = new Set(input.owned);
      const placements = input.placements.filter((p) => owned.has(p.id));
      const built = leaf(key, input);
      tile = {
        level,
        x,
        z,
        wayEdgeErrorBlocks,
        children: mask,
        placements,
        decorations: input.decorations,
        built,
      };
    } else {
      const below = [0, 1, 2, 3].map((n) => {
        const child = children.get(regionalTileKey(level - 1, x * 2 + (n & 1), z * 2 + (n >> 1)));
        if (!child) throw new Error('Missing regional sibling');
        return child;
      });
      const placements = below
        .flatMap((c) => c.placements)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const reuse = parentMesh(tiles, record, children.get(key));
      const built = buildParent({ kind: 'parent', level, x, z, children: below }, context, reuse);
      tile = {
        level,
        x,
        z,
        wayEdgeErrorBlocks,
        children: mask,
        placements,
        decorations: [],
        built,
      };
    }
    const { columns, lights, errorTicks } = tile.built;
    // A padded leaf may change its GI without changing any reduction input.
    const old = children.get(key);
    if (
      !old ||
      old.errorTicks !== errorTicks ||
      placementsChanged(tile.placements, state, previous) ||
      !sameCover(old.columns, tile.built.columns)
    ) {
      changed.add(regionalTileKey(level + 1, Math.floor(x / 2), Math.floor(z / 2)));
    }
    children.set(key, {
      columns,
      lights,
      errorTicks,
      placements: tile.placements,
    });
    const packed = packTile(tile, neighbours, archetypeOf);
    return JSON.stringify(packed.record) === JSON.stringify(record)
      ? { record, file: { bytes: new Uint8Array() } }
      : packed;
  });
  return { packs, children };
}

function validEdit({ cell, action, material }: BlockEdit) {
  return (
    Array.isArray(cell) &&
    cell.length === 3 &&
    cell.every((n: number) => (n | 0) === n) &&
    (action === 'place' || action === 'break') &&
    typeof material === 'string' &&
    material.trim()
  );
}

export async function compileBlockEdits(
  source: BlockTileSource,
  tiles: RegionalEdits,
  committed: BlockStateSnapshot,
  command: BlockCommand,
  locate: (
    change: BlockEdit,
  ) => Omit<EditablePlacement, 'committed' | 'header' | 'layersFor'> | undefined,
) {
  const expected = tiles.revision;
  const ticket = { ...expected, revision: expected.revision + 1 };
  const { header, layersFor } = source;
  const columns: [number, number][] = [];
  const groups = new Map<
    string,
    { input: NonNullable<ReturnType<typeof locate>>; changes: BlockEdit[] }
  >();
  const ground = new Map(committed.ground);
  const instances = new Map(committed.instances);
  const seen = new Set<string>();
  for (const edit of command.changes) {
    if (!validEdit(edit) || seen.has(edit.cell.join())) throw new Error('Invalid cell');
    const [x, , z] = edit.cell;
    seen.add(edit.cell.join());
    columns.push([x, z]);
    const input = locate(edit);
    if (input) {
      const { id } = input.placement;
      const group = groups.get(id) ?? { input, changes: [] };
      group.changes.push(edit);
      groups.set(id, group);
    } else {
      const at = (n: number) => Math.floor(n / header.tileBlocks);
      const leaf = source.cut([at(x), at(z)]);
      const key = x + ',' + z;
      ground.set(key, changeGround(leaf, source.context, edit, ground.get(key)));
    }
  }
  const placements = [];
  for (const [id, { input, changes }] of groups) {
    const p = input.placement;
    columns.push([Math.floor(p.x), Math.floor(p.z)]);
    const { replacement, patch, grid } = await compileBlockPlacement(
      { ...input, header, layersFor, committed: instances.get(id)?.patch ?? new Map() },
      { ...command, changes },
    );
    const base = source.context.solids.get(replacement.design.id);
    if (!base) throw new Error('Missing source solid');
    const { voxels } = grid;
    const solid = patch.size
      ? {
          ...base,
          voxels,
          stacks: gridStacks(
            { size: grid.size, ground: Math.max(0, -base.originY), voxels },
            base.stacks,
            patch,
          ),
          dig: base.originY < 0 ? digOf(grid) : base.dig,
        }
      : base;
    includeCover(columns, header.tileBlocks, p, instances.get(id)?.solid ?? base, solid);
    instances.set(id, {
      slot: input.slot,
      patch,
      solid,
    });
    placements.push(replacement);
  }
  const footprint = [...new Map(columns.map((c) => [c.join(), c])).values()];
  const { packs, children } = buildChange(
    source,
    { ground, instances, children: committed.children },
    tiles,
    tiles.dependencies(footprint),
    command.changes,
    committed,
  );
  const product: BlockProduct = {
    ticket,
    commandId: command.commandId,
    columns: footprint,
    placements,
    records: packs.map((p) => p.record),
    completed: packs.map(({ record, file }) => ({
      ticket,
      key: regionalChunkKey(ticket.world, record),
      bytes: tiles.changedBytes(record, file.bytes),
    })),
  };
  return { product, state: { ground, instances, children } };
}
