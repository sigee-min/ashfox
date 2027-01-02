import type { SimulationInput } from '../../../spec/simulation';
import {
  regionalTileKey,
  regionalSupportOrder,
  type RegionalLayer,
  type RegionalFragment,
  type RegionalPlacement,
  type RegionalArchetype,
  type Box16,
} from '../../../spec/regionalIndex';
import {
  checkVoxel,
  voxelTrimTable,
  type VoxelTileBounds,
  type VoxelInput,
} from '../../../spec/regionalVoxels';
import {
  readVoxelRecords,
  type VoxelPaletteSummary,
  voxelPlacement,
  voxelInput,
  voxelResult,
} from '../../../spec/voxelRecords';
import {
  VoxelRuntime,
  type VoxelPageSink,
  type VoxelGeneration,
  type VoxelPoint,
  type VoxelTileSources,
} from './runtime';
import {
  readRegionalInputs,
  regionalGridOrigin,
  regionalVoxelBytes,
  regionalPlacements,
  type RegionalSource,
} from '../regionalSource';
import { readSpatial } from '../../../spec/spatial';
export interface VoxelResident {
  directory: VoxelInput['directory'];
  /** `VoxelInput.known` for the next load, from the checks of the last one. */
  passed?: ReadonlySet<number>;
  /** The ranges stay resident while `scope` lasts. */
  fetch(ids: ReadonlySet<number>, scope: AbortSignal): Promise<(DataView | undefined)[]>;
  transforms?: (DataView | undefined)[];
  model?: number;
  layers: readonly RegionalLayer[];
  tile?: VoxelTileBounds;
  placed?: readonly RegionalPlacement[];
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
  id: number;
}
export type VoxelSection = ReturnType<typeof readVoxelRecords>;
export interface VoxelBrick {
  demand: number;
  at: VoxelPoint;
  frame: ReturnType<typeof voxelPlacement>;
  transform: DataView;
  section: VoxelSection;
  grid: number;
  light: number;
  palette: number;
  terrain: boolean;
}
export function absoluteVoxelCell({ frame }: VoxelBrick, [x, y, z]: VoxelPoint): VoxelPoint {
  for (let i = 0; i < frame.yaw; i++) [x, z] = [-1 - z, x];
  return [x + frame.x, y + Math.floor(frame.y / 2), z + frame.z];
}
function voxelIntern(table: Map<string, number>, key: string) {
  const found = table.get(key);
  if (found !== undefined) return found;
  const id = table.size;
  table.set(key, id);
  return id;
}

type VoxelSlot = VoxelBlockRow | { name: string; bits: number };

class VoxelCatalog {
  readonly rows: VoxelBlockRow[] = [];
  private readonly mapping = new Map<number, VoxelSlot[]>();
  private readonly dictionaries = new Map<string, number>();
  private readonly faces = new Map<string, number>();
  private readonly states = new Map<string, number>();

  constructor(models: NonNullable<VoxelGeneration['blocks']>) {
    for (const { block } of models)
      for (let mask = block.mask; mask; mask &= mask - 1) this.capacity -= 4;
    this.checkCapacity(0);
  }

  private capacity = 65535;

  private checkCapacity(count: number) {
    if (count > this.capacity) throw new Error('Voxel state capacity exceeded (65535)');
  }

  remap(poses: Map<string, Uint16Array>) {
    const mapping = new Map<number, Uint16Array>();
    for (const [palette, slots] of this.mapping)
      mapping.set(
        palette,
        Uint16Array.from(slots, (row) => {
          const id = 'id' in row ? row.id : poses.get(row.name)?.[row.bits];
          checkVoxel(id);
          return id;
        }),
      );
    return mapping;
  }

  add(
    d: VoxelResident['directory'],
    { id, fractions, faces, refs, ends, boxes }: VoxelPaletteSummary,
  ) {
    // Projection inherits the first ordinary block's entire fraction dictionary.
    const dictionary = voxelIntern(this.dictionaries, fractions.join());
    const resolved = new Uint32Array(faces.length / 3);
    for (let i = 0; i < faces.length; i += 3) {
      const m = d.materials[faces[i]!]!;
      const e = m.emission,
        source = e?.source;
      resolved[i / 3] = voxelIntern(
        this.faces,
        JSON.stringify([
          !!d.size,
          m.block,
          m.layer,
          m.tint,
          m.surface,
          m.albedo?.map(Math.fround),
          e?.joint,
          source && [
            source.color.map(Math.fround),
            Math.fround(source.intensity),
            Math.fround(source.radius),
          ],
          d.uv[faces[i + 1]!],
          faces[i + 2],
        ]),
      );
    }
    const slots: VoxelSlot[] = [];
    let start = 0;
    for (const [i, end] of ends.entries()) {
      const a = refs[i * 3]!,
        b = refs[i * 3 + 1]!;
      if (start === end) {
        slots.push({ name: d.blocks![a]!, bits: b });
        continue;
      }
      const geometry = [];
      for (; start < end; start++) {
        const offset = start * 12;
        for (let j = 0; j < 6; j++) geometry.push(boxes[offset + j]);
        for (let j = 6; j < 12; j++) geometry.push(resolved[boxes[offset + j]!]!);
      }
      const collision = d.collisions[a]!;
      const transmission = d.transmissions[b]!;
      const index = voxelIntern(
        this.states,
        JSON.stringify([
          dictionary,
          geometry,
          collision.material,
          collision.flags,
          collision.boxes ?? [],
          !!collision.climbable,
          !!collision.standable,
          transmission,
        ]),
      );
      if (index === this.rows.length) {
        this.checkCapacity(index + 1);
        const material = d.materials[refs[i * 3 + 2]!]!;
        const source = material.emission?.source;
        this.rows.push({
          id: 0,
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
        });
      }
      slots.push(this.rows[index]!);
    }
    this.mapping.set(id, slots);
  }
}
/** Terrain has one frame, and its record is the same in every load. */
const TERRAIN_FRAME = new DataView(new ArrayBuffer(21));
function voxelBricks(
  runtime: VoxelRuntime,
  input: VoxelResident,
  section: VoxelSection,
  bricks: VoxelBrick[],
  demands: Uint8Array[],
) {
  const terrain = !!input.tile;
  const placements = terrain ? [TERRAIN_FRAME] : input.placements;
  checkVoxel(placements?.length);
  for (const [index, transform] of placements!.entries()) {
    const demand = demands[index]!;
    const frame = voxelPlacement(runtime.abi, transform);
    checkVoxel((frame.id === 0n) === terrain);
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
      });
  }
  for (const p of section.directory.placements ?? [])
    voxelPlacement(runtime.abi, section.slice(p.transform));
  section.finish();
}
/** What a tile record is built from, besides its palette's block ids. */
function voxelTileSources(brick: VoxelBrick): VoxelTileSources {
  if (!brick.demand) return [brick.transform];
  const grid = brick.section.slice(brick.grid);
  const light = brick.demand === SKY_ONLY ? undefined : brick.section.slice(brick.light);
  return [brick.transform, grid, light];
}
function voxelTileBytes([transform, grid, light]: VoxelTileSources, ids: Uint16Array) {
  const parts = [transform, grid, grid && ids, light].filter((data) => data !== undefined);
  const out = new Uint8Array(parts.reduce((n, data) => n + data.byteLength, 0));
  let offset = 0;
  for (const data of parts) {
    out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset);
    offset += data.byteLength;
  }
  return out;
}
function linkVoxelBlocks(
  runtime: VoxelRuntime,
  catalog: VoxelCatalog,
  models: NonNullable<VoxelGeneration['blocks']>,
) {
  const blocks: (
    | VoxelBlockRow
    | ((typeof models)[number] & {
        bits: number;
        material: string;
        layer: number;
        emission: number;
      })
  )[] = catalog.rows;
  const poses = new Map<string, Uint16Array>();
  for (const m of models) blocks.push({ ...m, bits: 0, material: m.name, layer: 0, emission: 0 });
  blocks.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const linked: typeof blocks = [];
  for (const [i, b] of blocks.entries()) {
    if ('block' in b) {
      checkVoxel(blocks[i - 1]?.name !== b.name && blocks[i + 1]?.name !== b.name);
      const end = runtime.block(
        b.name,
        0,
        0,
        b.block.mask,
        0,
        1,
        0,
        0,
        0,
        [0, 0, 0],
        b.block.boxes,
      );
      const variants = new Uint16Array(64);
      for (let bits = 0; bits < 64; bits++)
        if (b.block.mask & (1 << (bits >> 2))) variants[bits] = linked.push({ ...b, bits });
      checkVoxel(linked.length === end);
      poses.set(b.name, variants);
      continue;
    }
    linked.push(b);
    const mask = Number(b.solid);
    b.id = runtime.block(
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
  return { blocks: linked, mapping: catalog.remap(poses) };
}
// Equal logical names retain this order, then first palette occurrence and state.
// Resident arrival order must never choose a different physical placement.
function voxelSectionOrder(a: VoxelResident, b: VoxelResident) {
  if (a.tile && b.tile) return a.tile.x - b.tile.x || a.tile.z - b.tile.z;
  if (a.tile || b.tile) return a.tile ? 1 : -1;
  return a.model! - b.model!;
}

export interface VoxelInterest {
  keys: Set<string>;
  eye?: VoxelPoint;
  ahead?: VoxelPoint;
  pins: ReadonlySet<string>;
  visible?: ReadonlySet<VoxelPoint>;
  selected?: Map<string, RegionalFragment[]>;
  views?: Map<DataView, { eye: VoxelPoint; ahead?: VoxelPoint; visible: ReadonlySet<VoxelPoint> }>;
}
interface VoxelProjection {
  sink: VoxelPageSink;
  current(): boolean;
  section(input: VoxelResident, section: VoxelSection, demands: Uint8Array[]): Promise<void>;
  prepare(bricks: VoxelBrick[]): Promise<void>;
}
async function voxelSupports(
  residents: readonly VoxelResident[],
  cover: VoxelInterest,
  signal: AbortSignal,
) {
  const carriers = new Map<RegionalFragment, Set<string>>();
  const slices = new Map<RegionalFragment, DataView>();
  const entries = residents
    .filter((r) => r.placements)
    .map((r) => {
      const fragments = new Set(r.placed!.flatMap((p) => cover.selected?.get(p.id) ?? []));
      return { r, fragments, ids: new Set([...fragments].map((f) => f.trim!)) };
    })
    .filter((e) => e.ids.size);
  await readRegionalInputs(
    entries,
    signal,
    ({ r, ids }) => regionalVoxelBytes(r.directory, ids),
    ({ r, ids }) => r.fetch(ids, signal),
    ({ r, fragments }, data) => {
      for (const f of fragments) {
        const bytes = data[f.trim!]!;
        slices.set(f, bytes);
        const cells = new Set<string>();
        for (const row of voxelTrimTable(bytes, r.directory).rows)
          for (const [x, y, z] of row.cells) cells.add([x >> 4, y >> 4, z >> 4].join());
        carriers.set(f, cells);
      }
    },
  );
  return { carriers, slices };
}
function voxelChanges(previous?: VoxelRuntime) {
  const changes = new Map<bigint, Map<string, VoxelPoint>>();
  for (const {
    placement,
    cell: [x, y, z],
  } of previous?.save().cells ?? []) {
    const at: VoxelPoint = [x >> 4, y >> 4, z >> 4];
    let edited = changes.get(placement);
    if (!edited) changes.set(placement, (edited = new Map()));
    edited.set(at.join(), at);
  }
  return changes;
}
function voxelPinnedPlacements(residents: readonly VoxelResident[], pins: ReadonlySet<string>) {
  const pinned = new Set<string>();
  for (const r of residents)
    if (r.tile && pins.has(regionalTileKey(0, r.tile.x, r.tile.z)))
      for (const placement of r.placed ?? []) pinned.add(placement.id);
  return pinned;
}

const SKY_ONLY = 4;
function voxelDemand(
  runtime: VoxelRuntime,
  residents: readonly VoxelResident[],
  cover: VoxelInterest,
  carriers: Map<RegionalFragment, Set<string>>,
  previous?: VoxelRuntime,
) {
  const changes = voxelChanges(previous);
  const pinned = voxelPinnedPlacements(residents, cover.pins);
  // Install the terrain footprint once before transforming each placement.
  const terrain = residents.filter((r) => r.tile);
  const baked = voxelPlan(runtime, terrain, cover, cover, false, changes.get(0n));
  let offset = 0;
  return residents.map((r) => {
    if (r.tile) {
      const start = offset;
      offset += r.directory.bricks.length;
      return voxelSlices(r, [baked.subarray(start, offset)], cover);
    }
    const demands = r.placements!.map((transform, i) => {
      const id = r.placed![i]!.id;
      const selected = cover.selected?.get(id) ?? [];
      const supports = new Set<string>();
      for (const f of selected) for (const key of carriers.get(f)!) supports.add(key);
      const plan = voxelPlan(
        runtime,
        [r],
        cover.views?.get(transform) ?? {},
        cover,
        pinned.has(id),
        changes.get(transform.getBigUint64(0, true)),
        supports,
        transform,
      );
      if (!selected.length) for (let j = 0; j < plan.length; j++) if (plan[j] === 3) plan[j] = 2;
      return plan;
    });
    return voxelSlices(r, demands, cover);
  });
}

function voxelPlan(
  runtime: VoxelRuntime,
  leaves: readonly VoxelResident[],
  { eye, ahead, visible }: Pick<VoxelInterest, 'eye' | 'ahead' | 'visible'>,
  { keys, pins }: VoxelInterest,
  structurePinned: boolean,
  edited = new Map<string, VoxelPoint>(),
  supports?: Set<string>,
  transform?: DataView,
) {
  const count = leaves.reduce((n, r) => n + r.directory.bricks.length, 0);
  const ground = leaves[0]?.tile;
  const prefix = (ground ? leaves.length : 0) + Number(!!eye);
  const header = transform ? 34 : 1;
  const input = new Uint8Array(header + 13 * (count + prefix + edited.size));
  if (transform) {
    input[0] = 1;
    input.set(new Uint8Array(transform.buffer, transform.byteOffset, 21), 1);
    const size = leaves[0]!.directory.size!;
    const dimensions = new DataView(input.buffer, 22);
    size.forEach((n, i) => dimensions.setInt32(4 * i, n, true));
  }
  const bytes = input.subarray(header);
  const view = new DataView(bytes.buffer, header);
  const write = (index: number, at: VoxelPoint, flags: number) => {
    for (let i = 0; i < 3; i++) view.setInt32(index * 13 + 4 * i, at[i]!, true);
    bytes[index * 13 + 12] = flags;
  };
  if (eye) write(0, eye, 0);
  let cursor = prefix;
  const near = (at: VoxelPoint, point: VoxelPoint) =>
    at.every((v, i) => Math.abs(v - point[i]!) <= 1);
  for (const [index, r] of leaves.entries()) {
    const active = !!r.tile && keys.has(regionalTileKey(0, r.tile.x, r.tile.z));
    const simulation = r.tile ? pins.has(regionalTileKey(0, r.tile.x, r.tile.z)) : structurePinned;
    if (r.tile)
      write(
        index + Number(!!eye),
        [r.tile.x, r.tile.side, r.tile.z],
        16 | Number(active) | (Number(simulation) << 1),
      );
    for (const { at, solid } of r.directory.bricks) {
      const changed = edited.size > 0 && edited.delete(at.join());
      const reachable =
        supports?.has(at.join()) ||
        (eye && near(at, eye)) ||
        (ahead && near(at, ahead)) ||
        (active && changed);
      write(
        cursor++,
        at,
        Number(!!visible?.has(at)) |
          (Number(reachable) << 1) |
          (Number(solid) << 2) |
          (Number(changed) << 3) |
          (Number(simulation) << 6),
      );
    }
  }
  for (const at of edited.values()) {
    checkVoxel(ground);
    const key = regionalTileKey(
      0,
      Math.floor((at[0] * 16) / ground.side),
      Math.floor((at[2] * 16) / ground.side),
    );
    write(cursor++, at, 32 | 8 | (Number(keys.has(key)) << 1) | (Number(pins.has(key)) << 6));
  }
  const abi = voxelInput(runtime.abi, input.subarray(0, header + cursor * 13));
  const start = voxelResult(abi.demand(Number(!!eye)));
  return new Uint8Array(abi.memory.buffer, start, count).slice();
}

function voxelSlices(input: VoxelResident, demands: Uint8Array[], cover: VoxelInterest) {
  const { directory } = input;
  const ids = new Set<number>();
  const selected = new Set<number>();
  const masks = new Set<number>();
  const fragments = new Set<RegionalFragment>();
  for (const i of (input.placements ?? []).keys()) {
    const rows = cover.selected?.get(input.placed![i]!.id) ?? [];
    for (const f of rows) {
      fragments.add(f);
    }
  }
  for (const [i, { palette, grid, light }] of directory.bricks.entries()) {
    ids.add(palette);
    if (!demands.some((d) => d[i])) continue;
    selected.add(i);
    ids.add(grid);
    if (demands.some((d) => d[i] && d[i] !== SKY_ONLY)) ids.add(light);
    else masks.add(i);
  }

  return { input, demands, ids, selected, masks, fragments: [...fragments] };
}
/** Thousands of bricks register here, so it gives the frame back as it goes. */
async function bindVoxelDirectory(
  bricks: VoxelBrick[],
  runtime: VoxelRuntime,
  mapping: Map<number, Uint16Array>,
  signal: AbortSignal,
) {
  bricks.sort((a, b) =>
    a.frame.id === b.frame.id
      ? a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2]
      : a.frame.id < b.frame.id
        ? -1
        : 1,
  );
  let since = performance.now();
  for (const brick of bricks) {
    if (performance.now() - since > 8) {
      await new Promise((resolve) => setTimeout(resolve));
      signal.throwIfAborted();
      since = performance.now();
    }
    const sources = voxelTileSources(brick);
    runtime.tile(
      brick.at,
      brick.demand ? brick.palette : -1,
      voxelTileBytes(sources, mapping.get(brick.palette)!),
      brick.frame.id,
      brick.demand,
      brick.demand && brick.demand !== SKY_ONLY ? brick.section.slice(brick.light).byteLength : 0,
      brick.section.directory.size,
      sources,
    );
  }
}
export function voxelLocalInterest(
  transform: DataView,
  { eye, ahead }: { eye: VoxelPoint; ahead?: VoxelPoint },
) {
  const yaw = transform.getUint8(20);
  checkVoxel(yaw < 4);
  const tx = transform.getInt32(8, true),
    ty = transform.getInt32(12, true) / 2,
    tz = transform.getInt32(16, true);
  const local = ([x, y, z]: VoxelPoint): VoxelPoint => {
    x -= tx;
    z -= tz;
    for (let i = 0; i < yaw; i++) [x, z] = [z, -x];
    return [Math.floor(x / 16), Math.floor((y - ty) / 16), Math.floor(z / 16)];
  };
  return { eye: local(eye), ahead: ahead && local(ahead) };
}

/** The leaf under the eye first, then the way ahead, the structures, the ground by distance. */
function voxelReadOrder({ eye, ahead }: VoxelInterest) {
  const rank = ({ tile }: VoxelResident) => {
    if (!tile) return 1;
    const gap = (point?: VoxelPoint) =>
      point
        ? Math.max(
            ...[point[0] - (tile.x * tile.side) / 16, point[2] - (tile.z * tile.side) / 16].map(
              (v) => Math.max(-v, v + 1 - tile.side / 16, 0),
            ),
          )
        : Infinity;
    return gap(eye) && (gap(ahead) ? 1 + gap(eye) : 0.5);
  };
  return (a: { input: VoxelResident }, b: { input: VoxelResident }) =>
    rank(a.input) - rank(b.input);
}
/** Open verified regional ranges from host readers. Interest coordinates are in bricks.
 * Resident ranges are borrowed through open. Dispose runtime when the generation retires. */
export async function openVoxelData(
  module: SimulationInput,
  generation: VoxelGeneration,
  residents: readonly VoxelResident[],
  cover: VoxelInterest,
  signal: AbortSignal,
  previous?: VoxelRuntime,
  projection?: VoxelProjection,
) {
  const catalog = new VoxelCatalog(generation.blocks ?? []);
  const bricks: VoxelBrick[] = [];
  let faceCount = 0;
  const runtime = new VoxelRuntime(module, generation, projection?.sink, true, previous);
  try {
    const ordered = [...residents].sort(voxelSectionOrder);
    const { carriers, slices } = await voxelSupports(ordered, cover, signal);
    const inputs = voxelDemand(runtime, ordered, cover, carriers, previous);
    const held: (DataView | undefined)[][] = [];
    const passed: ReadonlySet<number>[] = [];
    // All are asked for at once, near ground first. The source bounds the open requests and
    // the residency their bytes. The sections still link in their own order.
    const reads = new Map<VoxelResident, ReturnType<VoxelResident['fetch']>>();
    for (const { input, ids } of [...inputs].sort(voxelReadOrder(cover))) {
      const read = input.fetch(ids, signal);
      void read.catch(() => {});
      reads.set(input, read);
    }
    for (const { input, demands, selected, masks, fragments } of inputs) {
      const data = await reads.get(input)!;
      signal.throwIfAborted();
      const { directory } = input;
      for (const { transform } of directory.placements ?? [])
        data[transform] = input.transforms![transform];
      for (const f of fragments) data[f.trim!] = slices.get(f)!;
      held.push(data);
      checkVoxel(!projection || projection.current());
      const section = readVoxelRecords(
        runtime.abi,
        { directory, selected, masks, data, fragments, known: input.passed },
        input.layers,
        input.tile,
        faceCount,
        (summary) => catalog.add(directory, summary),
      );

      passed.push(section.passed);
      faceCount += directory.materials.length;
      await projection?.section(input, section, demands);
      voxelBricks(runtime, input, section, bricks, demands);
    }
    const { blocks, mapping } = linkVoxelBlocks(runtime, catalog, generation.blocks ?? []);
    await bindVoxelDirectory(bricks, runtime, mapping, signal);

    await projection?.prepare(bricks);
    signal.throwIfAborted();
    checkVoxel(!projection || projection.current());
    await runtime.open(previous);
    for (const [i, { input }] of inputs.entries()) {
      input.passed = passed[i];
      held[i]!.length = 0;
    }
    return { runtime, bricks, blocks };
  } catch (error) {
    runtime.dispose();
    throw error;
  }
}
function voxelFrameId(source: RegionalSource, placement: RegionalPlacement, view: DataView) {
  const design = source.index.header.archetypes[placement.archetype]!;
  checkVoxel(design.voxels && view.byteLength === 21 && placement.turn < 4);
  const [x, y, z] = regionalGridOrigin(design, placement);
  checkVoxel(
    view.getInt32(8, true) === x &&
      view.getInt32(12, true) === 2 * y &&
      view.getInt32(16, true) === z &&
      view.getUint8(20) === (4 - placement.turn) % 4,
  );
  return view.getBigUint64(0, true);
}
export async function voxelResidents(source: RegionalSource, signal: AbortSignal) {
  const { header, tiles } = source.index;
  const { arrays, tileBlocks: side } = header;
  const decks: [number, number, number, number, number, number][] = [];
  const residents: VoxelResident[] = [];
  const placements = new Map<string, RegionalPlacement>();
  const models = new Map<number, { view: DataView; placement: RegionalPlacement }[]>(),
    names = new Map<bigint, string>();
  const sources = new Map<
    bigint,
    { id: string; design: RegionalArchetype; removed: Set<string> }
  >();
  const removed = new Set<string>();
  const leaves = [...tiles.values()]
    .filter((t) => t.voxels)
    .map((tile) => {
      const directory = tile.voxels!;
      const { x, z } = tile;
      const leaf: (typeof residents)[number] = {
        directory,
        fetch: (ids, scope) => source.voxelRanges(directory, ids, scope),
        tile: { x, z, side },
        layers: arrays.terrain!.layers,
      };
      residents.push(leaf);
      const rows = directory.placements!;
      return {
        tile,
        leaf,
        directory,
        rows,
        ids: new Set(rows.map((r) => r.transform)),
      };
    });
  await readRegionalInputs(
    leaves.filter(({ tile, rows }) => rows.length || tile.placements || tile.deckIndices),
    signal,
    ({ directory, ids, tile }) =>
      regionalVoxelBytes(directory, ids) +
      (tile.sections.placements?.length ?? 0) +
      (tile.deckIndices ? tile.sections.spatial!.length : 0),
    ({ directory, ids, tile }, scope) =>
      Promise.all([
        source.voxelRanges(directory, ids, scope),
        regionalPlacements(source, tile, scope),
        tile.deckIndices ? source.sections(tile, ['spatial'], scope) : undefined,
      ]),
    ({ leaf, rows, tile }, [data, owned, sections]) => {
      if (sections) {
        const spatial = sections.get('spatial');
        checkVoxel(spatial);
        for (const [layer, , x, y, z, u, v, w] of readSpatial(spatial, true).boxes)
          if (layer === 'bridge') {
            const a = tile.x * side,
              b = tile.z * side;
            decks.push([a + x / 16, y / 8, b + z / 16, a + u / 16, v / 8, b + w / 16]);
          }
      }
      leaf.transforms = data;
      leaf.placed = owned;
      for (const p of owned) {
        checkVoxel(!placements.has(p.id));
        placements.set(p.id, p);
      }
      for (const { id, transform } of rows) {
        const placement = owned.find((p) => p.id === id)!;
        const { archetype } = placement;
        const view = data[transform]!;
        const key = voxelFrameId(source, placement, view);
        checkVoxel(key !== 0n && !names.has(key));
        names.set(key, id);
        const design = header.archetypes[archetype]!;
        if (design.lights?.length) sources.set(key, { id, design, removed });
        const list = models.get(archetype) ?? [];
        list.push({ view, placement });
        models.set(archetype, list);
      }
    },
  );
  for (const [id, rows] of models) {
    const directory = header.archetypes[id]!.voxels!;
    residents.push({
      directory,
      placements: rows.map((r) => r.view),
      placed: rows.map((r) => r.placement),
      layers: arrays.archetype!.layers,
      fetch: (ids, scope) => source.voxelRanges(directory, ids, scope),
      model: id,
    });
  }
  return {
    residents,
    names,
    sources,
    decks,
    removed,
    order: regionalSupportOrder(placements, header),
  };
}
