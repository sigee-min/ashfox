import type { Box16 } from '../../../spec/regionalIndex';
import { checkVoxel, type VoxelTileBounds } from '../../../spec/regionalVoxels';
import { readVoxelRecords, voxelPlacement } from '../../../spec/voxelRecords';
import { VoxelRuntime, type VoxelGeneration, type VoxelPoint } from './runtime';
import {
  voxelTrims,
  type VoxelModels,
  type VoxelTrimPlacement,
  type VoxelTrimSource,
} from './trim';
import { VoxelArena, type VoxelFace, type VoxelMount } from './arena';

interface VoxelResident {
  bytes: Uint8Array;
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
    for (const { at, palette, grid, light } of section.directory.bricks)
      bricks.push({
        at,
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
function voxelSectionOrder({ bytes: a }: VoxelResident, { bytes: b }: VoxelResident) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}
async function openVoxelRegion(
  module: BufferSource,
  generation: VoxelGeneration,
  mount: VoxelMount,
  residents: readonly VoxelResident[],
) {
  const faces: VoxelFace[] = [],
    blocks: VoxelBlockRow[] = [],
    bricks: VoxelBrick[] = [];
  const mapping = new Map<number, Uint16Array>();
  const arena = new VoxelArena(mount, faces, generation.quads);
  let runtime: VoxelRuntime | undefined;
  try {
    runtime = new VoxelRuntime(module, generation, arena);
    const terrain = new Set<number>(),
      archetype = new Set<number>();
    for (const input of [...residents].sort(voxelSectionOrder)) {
      const section = readVoxelRecords(
        runtime.abi,
        input.bytes,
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
      voxelBricks(runtime, input, section, bricks, arena, trim);
    }
    linkVoxelBlocks(runtime, blocks);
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
        brick.palette,
        voxelTileBytes(brick, mapping.get(brick.palette)!),
        brick.frame.id,
        brick.section.slice(brick.light).byteLength,
        brick.section.directory.size,
      );
      arena.add(brick);
    }
    // The static entry cover can finish later or omit layers used by editable pages.
    await Promise.all([
      mount.layers('terrain', [...terrain]),
      mount.layers('archetype', [...archetype]),
    ]);
    runtime.open();
    linkVoxelAnchors(runtime, arena, bricks);
    return { runtime, arena, bricks, blocks };
  } catch (error) {
    if (runtime) runtime.dispose();
    else arena.dispose();
    throw error;
  }
}
export { absoluteVoxelCell, openVoxelRegion };
