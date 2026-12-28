import { regionalTileKey, type Box16 } from '../../../spec/regionalIndex';
import { checkVoxel, type VoxelTileBounds, type VoxelInput } from '../../../spec/regionalVoxels';
import {
  readVoxelRecords,
  voxelPlacement,
  voxelInput,
  voxelResult,
} from '../../../spec/voxelRecords';
import { readRegionalInputs, regionalVoxelBytes } from '../regionalSource';
import { VoxelRuntime, type VoxelGeneration, type VoxelPoint } from './runtime';
import {
  voxelTrims,
  type VoxelModels,
  type VoxelTrimPlacement,
  type VoxelTrimSource,
} from './trim';
import { VoxelArena, type VoxelFace, type VoxelMount } from './arena';

interface VoxelResident {
  directory: VoxelInput['directory'];
  fetch(ids: ReadonlySet<number>, scope: AbortSignal): Promise<(DataView | undefined)[]>;
  transforms?: (DataView | undefined)[];
  model?: number;
  layers: number;
  tile?: VoxelTileBounds;
  models?: VoxelModels;
  /** Transform slices from the owning leaf, one per occurrence of this archetype. */
  placements?: readonly DataView[];
}
interface VoxelBlockRow {
  layer: number;
  name: string;
  material: string;
  palette: number;
  state: number;
  solid: boolean;
  boxes?: readonly Box16[];
  loss: number;
  emission: number;
  flags: number;
  albedo: VoxelPoint;
  ids: Uint16Array;
}
type VoxelSection = ReturnType<typeof readVoxelRecords>;
interface VoxelBrick {
  demand: number;
  at: VoxelPoint;
  frame: ReturnType<typeof voxelPlacement>;
  transform: DataView;
  section: VoxelSection;
  grid: number;
  light: number;
  palette: number;
  terrain: boolean;
  panes: boolean;
  trim?: VoxelTrimPlacement;
}
function absoluteVoxelCell({ frame }: VoxelBrick, [x, y, z]: VoxelPoint): VoxelPoint {
  for (let i = 0; i < frame.yaw; i++) [x, z] = [-1 - z, x];
  return [x + frame.x, y + Math.floor(frame.y / 2), z + frame.z];
}
function voxelCatalog(
  section: VoxelSection,
  faces: VoxelFace[],
  blocks: VoxelBlockRow[],
  mapping: Map<number, Uint16Array>,
) {
  const d = section.directory;
  const uv = d.uv.map(([a, b, c, e, x, y]) => {
    checkVoxel(x === 0 && y === 0);
    const turned = a === 0 && b === 1 && c === -1 && e === 0;
    checkVoxel(turned || (a === 1 && b === 0 && c === 0 && e === 1));
    return Number(turned);
  });
  for (const material of d.materials) {
    const rgb = material.tint ? parseInt(material.tint.slice(1), 16) : 0xffffff;
    faces.push({
      layer: material.layer ?? 0,
      uv,
      tint: ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >>> 16),
    });
  }
  for (const { id, refs } of section.palettes.values()) {
    const ids = new Uint16Array(refs.length / 3);
    mapping.set(id, ids);
    for (let i = 0; i < ids.length; i++) {
      const collision = d.collisions[refs[i * 3]!]!;
      const transmission = d.transmissions[refs[i * 3 + 1]!]!;
      const material = d.materials[refs[i * 3 + 2]!]!;
      const source = material.emission?.source;
      blocks.push({
        name: material.block,
        material: collision.material,
        layer: material.layer ?? 0,
        palette: id,
        state: i + 1,
        solid: !!(collision.flags & 16),
        boxes: collision.boxes,
        flags: collision.flags,
        albedo: material.albedo ?? [0, 0, 0],
        loss: Math.max(1, Math.round(255 * (1 - transmission))),
        emission: source ? Math.min(255, Math.ceil(source.radius)) : 0,
        ids,
      });
    }
  }
}
function voxelBricks(
  runtime: VoxelRuntime,
  input: VoxelResident,
  section: VoxelSection,
  bricks: VoxelBrick[],
  arena: VoxelArena,
  demand: Uint8Array,
  trim?: VoxelTrimSource,
) {
  const terrain = !!input.tile;
  const panes = section.directory.materials.some((m) => !!m.tint);
  const placements = terrain ? [new DataView(new ArrayBuffer(21))] : input.placements;
  checkVoxel(placements?.length);
  for (const transform of placements!) {
    const frame = voxelPlacement(runtime.abi, transform);
    checkVoxel((frame.id === 0n) === terrain);
    const start = bricks.length;
    for (const [i, { at, palette, grid, light }] of section.directory.bricks.entries())
      bricks.push({
        at,
        demand: demand[i]!,
        frame,
        transform,
        section,
        palette: section.palettes.get(palette)!.id,
        grid,
        light,
        terrain,
        panes,
      });
    if (trim) {
      bricks[start]!.trim = arena.trim(trim);
      bricks[start]!.panes ||= trim.panes;
    }
  }
  for (const p of section.directory.placements ?? [])
    voxelPlacement(runtime.abi, section.slice(p.transform));
  section.finish();
}
function voxelTileBytes(brick: VoxelBrick, ids: Uint16Array) {
  const grid = brick.section.slice(brick.grid);
  const light = brick.section.slice(brick.light);
  const out = new Uint8Array(
    brick.transform.byteLength + grid.byteLength + ids.byteLength + light.byteLength,
  );
  let offset = 0;
  for (const data of [brick.transform, grid, ids, light]) {
    out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset);
    offset += data.byteLength;
  }
  return out;
}
function linkVoxelBlocks(runtime: VoxelRuntime, blocks: VoxelBlockRow[]) {
  blocks.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const b of blocks) {
    const mask = Number(b.solid);
    b.ids[b.state - 1] = runtime.block(
      b.name,
      b.palette,
      b.state,
      mask,
      b.emission,
      b.loss,
      b.loss === 255 ? 0 : 63,
      b.solid ? 0 : 63,
      b.flags,
      b.albedo,
      b.boxes,
    );
  }
}
function linkVoxelAnchors(runtime: VoxelRuntime, arena: VoxelArena, bricks: VoxelBrick[]) {
  for (let i = 0; i < bricks.length; i++) {
    const { frame, section } = bricks[i]!;
    const trim = bricks[i]!.trim;
    if (trim)
      for (const [id, row] of trim.source.rows.entries()) {
        arena.carriers(trim, id);
        for (const [x, y, z] of row.cells) checkVoxel(runtime.support({ tile: i, x, y, z }));
      }
    if (i && frame.id === bricks[i - 1]!.frame.id) continue;
    for (const { cell, prop } of section.directory.anchors ?? []) {
      arena.support(frame.id, prop);
      runtime.support({ tile: i, x: cell[0]!, y: cell[1]!, z: cell[2]! });
    }
  }
}

// Equal logical names retain this order, then first palette occurrence and state.
// Resident arrival order must never choose a different physical placement.
function voxelSectionOrder(a: VoxelResident, b: VoxelResident) {
  if (a.tile && b.tile) return a.tile.x - b.tile.x || a.tile.z - b.tile.z;
  if (a.tile || b.tile) return a.tile ? 1 : -1;
  return a.model! - b.model!;
}

function voxelDemand(
  runtime: VoxelRuntime,
  residents: readonly VoxelResident[],
  eye: VoxelPoint,
  visible: ReadonlySet<string>,
  previous?: VoxelRuntime,
) {
  const edited = new Set(
    previous
      ?.save()
      .cells.filter((c) => c.placement === 0n)
      .map((c) => c.cell.map((v) => v >> 4).join()),
  );
  const count = residents.reduce((n, r) => n + (r.tile ? r.directory.bricks.length : 0), 0);
  const bytes = new Uint8Array(13 * count);
  const view = new DataView(bytes.buffer);
  let cursor = 0;
  for (const r of residents) {
    if (!r.tile) continue;
    const draw = visible.has(regionalTileKey(0, r.tile.x, r.tile.z));
    for (const { at, solid } of r.directory.bricks) {
      for (let i = 0; i < 3; i++) view.setInt32(cursor + 4 * i, at[i]!, true);
      const near = at.every((v, i) => Math.abs(v - eye[i]!) <= 1);
      bytes[cursor + 12] =
        Number(draw) |
        (near ? 2 : 0) |
        (solid ? 4 : 0) |
        (edited.size && edited.has(at.join()) ? 8 : 0);
      cursor += 13;
    }
  }
  const abi = voxelInput(runtime.abi, bytes);
  const start = voxelResult(abi.demand(...eye));
  return new Uint8Array(abi.memory.buffer, start, count).slice();
}

function voxelSlices(input: VoxelResident, demand: Uint8Array) {
  const { directory } = input;
  const ids = new Set<number>();
  const selected = new Set<number>();
  for (const [i, { palette, grid, light }] of directory.bricks.entries()) {
    ids.add(palette);
    if (!demand[i]) continue;
    selected.add(i);
    ids.add(grid);
    ids.add(light);
  }

  if (directory.trim) {
    ids.add(directory.trim.exterior);
    if (directory.trim.interior !== undefined) ids.add(directory.trim.interior);
  }
  return { input, demand, ids, selected };
}
function bindVoxelDirectory(
  bricks: VoxelBrick[],
  runtime: VoxelRuntime,
  arena: VoxelArena,
  mapping: Map<number, Uint16Array>,
) {
  const empty = new Uint8Array(21);
  bricks.sort((a, b) =>
    a.frame.id === b.frame.id
      ? a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2]
      : a.frame.id < b.frame.id
        ? -1
        : 1,
  );
  for (const brick of bricks) {
    runtime.tile(
      brick.at,
      brick.demand ? brick.palette : -1,
      brick.demand ? voxelTileBytes(brick, mapping.get(brick.palette)!) : empty,
      brick.frame.id,
      brick.demand,
      brick.demand ? brick.section.slice(brick.light).byteLength : 0,
      brick.section.directory.size,
    );
    arena.add(brick);
  }
}
async function openVoxelRegion(
  module: BufferSource,
  generation: VoxelGeneration,
  mount: VoxelMount,
  residents: readonly VoxelResident[],
  visible: ReadonlySet<string>,
  signal: AbortSignal,
  previous?: VoxelRuntime,
) {
  const faces: VoxelFace[] = [],
    blocks: VoxelBlockRow[] = [],
    bricks: VoxelBrick[] = [];
  const mapping = new Map<number, Uint16Array>();
  const arena = new VoxelArena(mount, faces, generation.quads);
  let owned: VoxelRuntime | VoxelArena = arena;
  try {
    const runtime = new VoxelRuntime(module, generation, arena);
    owned = runtime;
    const terrain = new Set<number>(),
      archetype = new Set<number>();
    const ordered = [...residents].sort(voxelSectionOrder);
    const plan = voxelDemand(runtime, ordered, mount.eye(), visible, previous);
    let start = 0;
    const held: (DataView | undefined)[][] = [];
    const inputs = ordered.map((input) => {
      const n = input.directory.bricks.length;
      const demand = input.tile ? plan.subarray(start, start + n) : new Uint8Array(n).fill(2);
      if (input.tile) start += n;
      return voxelSlices(input, demand);
    });
    await readRegionalInputs(
      inputs,
      signal,
      ({ input, ids }) => regionalVoxelBytes(input.directory, ids),
      ({ input, ids }, scope) => input.fetch(ids, scope),
      async ({ input, demand, selected }, data) => {
        const { directory } = input;
        for (const { transform } of directory.placements ?? [])
          data[transform] = input.transforms![transform];
        held.push(data);
        checkVoxel(mount.current());
        const section = readVoxelRecords(
          runtime.abi,
          { directory, selected, data },
          input.layers,
          input.tile,
          faces.length,
        );
        const layers = input.tile ? terrain : archetype;
        for (const { layer } of section.directory.materials) if (layer != null) layers.add(layer);
        voxelCatalog(section, faces, blocks, mapping);
        const trim = input.tile
          ? undefined
          : await voxelTrims(section.directory, section.trim!, input.models!);
        voxelBricks(runtime, input, section, bricks, arena, demand, trim);
      },
    );
    linkVoxelBlocks(runtime, blocks);
    bindVoxelDirectory(bricks, runtime, arena, mapping);
    for (const data of held) data.length = 0;
    // The static entry cover can finish later or omit layers used by editable pages.
    await Promise.all([
      mount.layers('terrain', [...terrain]),
      mount.layers('archetype', [...archetype]),
    ]);
    checkVoxel(mount.current());
    runtime.open(previous);
    linkVoxelAnchors(runtime, arena, bricks);
    return { runtime, arena, bricks, blocks };
  } catch (error) {
    owned.dispose();
    throw error;
  }
}
export { absoluteVoxelCell, openVoxelRegion };
