import {
  regionalTileKey,
  type RegionalFragment,
  type RegionalPlacement,
  type RegionalHeader,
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
  voxelPlacement,
  voxelInput,
  voxelResult,
} from '../../../spec/voxelRecords';
import { regionalFragmentView, readRegionalInputs, regionalVoxelBytes } from '../regionalSource';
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
  placed?: readonly RegionalPlacement[];
  /** Transform slices from the owning leaf, one per occurrence of this archetype. */
  placements?: readonly DataView[];
}
interface VoxelPaletteLink {
  ids: Uint16Array;
  slot: number;
  bits: number;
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
  links: Map<string, VoxelPaletteLink[]>,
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
    const rgb = material.tint && parseInt(material.tint.slice(1), 16);
    faces.push({
      ground: !d.size,
      layer: material.layer,
      uv,
      tint:
        typeof rgb === 'number' ? ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >>> 16) : undefined,
    });
  }
  for (const { id, refs } of section.palettes.values()) {
    const ids = new Uint16Array(refs.length / 3);
    mapping.set(id, ids);
    for (let i = 0; i < ids.length; i++) {
      if (refs[i * 3 + 2] === 0xffffffff) {
        const name = d.blocks![refs[i * 3]!]!;
        const entries = links.get(name) ?? [];
        entries.push({ ids, slot: i, bits: refs[i * 3 + 1]! });
        links.set(name, entries);
        continue;
      }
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
  demands: Uint8Array[],
  trims: ReadonlyMap<DataView, { source: VoxelTrimSource; at: VoxelPoint }>,
) {
  const terrain = !!input.tile;
  const placements = terrain ? [new DataView(new ArrayBuffer(21))] : input.placements;
  checkVoxel(placements?.length);
  for (const [index, transform] of placements!.entries()) {
    const demand = demands[index]!;
    const frame = voxelPlacement(runtime.abi, transform);
    checkVoxel((frame.id === 0n) === terrain);
    const trim = trims.get(transform);
    for (const [i, { at, palette, grid, light }] of section.directory.bricks.entries())
      bricks.push({
        at,
        trim: trim?.at === at ? arena.trim(trim.source) : undefined,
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
function linkVoxelBlocks(
  runtime: VoxelRuntime,
  rows: VoxelBlockRow[],
  links: Map<string, VoxelPaletteLink[]>,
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
  )[] = rows;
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
      for (const { ids, slot, bits } of links.get(b.name) ?? []) {
        checkVoxel(variants[bits]);
        ids[slot] = variants[bits]!;
      }
      links.delete(b.name);
      continue;
    }
    linked.push(b);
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
  checkVoxel(!links.size);
  return linked;
}
function linkVoxelAnchors(runtime: VoxelRuntime, arena: VoxelArena, bricks: VoxelBrick[]) {
  for (const [tile, { trim }] of bricks.entries()) {
    if (!trim) continue;
    for (const [id, row] of trim.source.rows.entries()) {
      arena.carriers(trim, id);
      for (const [x, y, z] of row.cells) checkVoxel(runtime.support({ tile, x, y, z }));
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

interface VoxelSight {
  eye: VoxelPoint;
  ahead?: VoxelPoint;
  sees(at: VoxelPoint, max?: VoxelPoint): boolean;
  casts(at: VoxelPoint): boolean;
  position: VoxelPoint;
  target?: VoxelPoint;
}

function voxelLocalView(transform: DataView, sight: VoxelSight) {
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
  const world = ([x, y, z]: VoxelPoint): VoxelPoint => {
    for (let i = 0; i < yaw; i++) [x, z] = [-z, x];
    return [(x + tx) / 16, (y + ty) / 16, (z + tz) / 16];
  };
  return {
    eye: local(sight.position),
    ahead: sight.target && local(sight.target),
    world,
  };
}

function voxelFragmentCover(
  residents: readonly VoxelResident[],
  keys: Set<string>,
  sight: VoxelSight,
  header: RegionalHeader,
) {
  let signature = '';
  const side = header.tileBlocks;
  const fragments = new Map<RegionalFragment, RegionalPlacement[]>();
  const selected = new Map<string, RegionalFragment[]>();
  const sees = (min: VoxelPoint, max: VoxelPoint) => {
    const low: VoxelPoint = [min[0] / 16, min[1] / 16, min[2] / 16];
    const high: VoxelPoint = [max[0] / 16, max[1] / 16, max[2] / 16];
    return voxelIntersects(keys, side, low, high) && sight.sees(low, high);
  };
  for (const { placed, tile } of residents)
    for (const p of tile ? (placed ?? []) : []) {
      const design = header.archetypes[p.archetype]!;
      if (!design.fragments) continue;
      const rows = regionalFragmentView(
        design,
        p,
        sight.position,
        header.blockMeters,
        sees,
        true,
        sight.target,
      );
      selected.set(p.id, rows);
      signature += '|' + JSON.stringify(rows.map((f) => f.id));
      for (const f of rows) {
        const placements = fragments.get(f) ?? [];
        placements.push(p);
        fragments.set(f, placements);
      }
    }
  return { fragments, selected, signature };
}
function voxelTerrainCover(
  directory: VoxelResident['directory'],
  sight: VoxelSight,
  visible: Set<VoxelPoint>,
  shadowOnly: Set<VoxelPoint>,
) {
  let signature = '';
  for (const [index, { at }] of directory.bricks.entries()) {
    if (!sight.sees(at)) {
      if (!sight.casts(at)) continue;
      shadowOnly.add(at);
      signature += 's';
    }
    visible.add(at);
    signature += ':' + index;
  }
  return signature;
}
function voxelCover(
  residents: readonly VoxelResident[],
  keys: Set<string>,
  sight: VoxelSight,
  header: RegionalHeader,
) {
  const visible = new Set<VoxelPoint>();
  const shadowOnly = new Set<VoxelPoint>();
  const views = new Map<
    DataView,
    { eye: VoxelPoint; ahead: VoxelPoint | undefined; visible: Set<VoxelPoint> }
  >();
  let signature = JSON.stringify([sight.eye, sight.ahead]);
  const side = header.tileBlocks;
  const {
    fragments,
    selected,
    signature: parts,
  } = voxelFragmentCover(residents, keys, sight, header);
  signature += parts;
  for (const { tile, directory, placements, placed } of residents) {
    if (tile && keys.has(regionalTileKey(0, tile.x, tile.z))) {
      signature += '|' + tile.x + ',' + tile.z;
      signature += voxelTerrainCover(directory, sight, visible, shadowOnly);
    }
    for (const [slot, transform] of (placements ?? []).entries()) {
      const { eye, ahead, world } = voxelLocalView(transform, sight);
      const seen = new Set<VoxelPoint>();
      views.set(transform, { eye, ahead, visible: seen });
      signature += JSON.stringify([eye, ahead]);
      if (!selected.get(placed![slot]!.id)?.length) continue;
      for (const [index, { at }] of directory.bricks.entries()) {
        const [x, y, z] = world([at[0] * 16 + 8, at[1] * 16 + 8, at[2] * 16 + 8]);
        const min: VoxelPoint = [x - 0.5, y - 0.5, z - 0.5];
        if (!sight.sees(min) || !voxelIntersects(keys, side, min, [x + 0.5, y + 0.5, z + 0.5]))
          continue;
        seen.add(at);
        signature += ':' + index;
      }
    }
  }
  return {
    keys,
    signature,
    visible,
    shadowOnly,
    eye: sight.eye,
    ahead: sight.ahead,
    views,
    fragments,
    selected,
  };
}
function voxelIntersects(keys: Set<string>, side: number, min: VoxelPoint, max: VoxelPoint) {
  for (let x = Math.floor((min[0] * 16) / side); x < (max[0] * 16) / side; x++)
    for (let z = Math.floor((min[2] * 16) / side); z < (max[2] * 16) / side; z++)
      if (keys.has(regionalTileKey(0, x, z))) return true;
  return false;
}
type VoxelCover = ReturnType<typeof voxelCover>;

async function voxelSupports(
  residents: readonly VoxelResident[],
  cover: VoxelCover,
  signal: AbortSignal,
) {
  const carriers = new Map<RegionalFragment, Set<string>>();
  const slices = new Map<RegionalFragment, DataView>();
  const entries = residents
    .filter((r) => r.placements)
    .map((r) => {
      const fragments = new Set(r.placed!.flatMap((p) => cover.selected.get(p.id) ?? []));
      return { r, fragments, ids: new Set([...fragments].map((f) => f.trim!)) };
    })
    .filter((e) => e.ids.size);
  await readRegionalInputs(
    entries,
    signal,
    ({ r, ids }) => regionalVoxelBytes(r.directory, ids),
    ({ r, ids }, scope) => r.fetch(ids, scope),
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
function voxelDemand(
  runtime: VoxelRuntime,
  residents: readonly VoxelResident[],
  cover: VoxelCover,
  carriers: Map<RegionalFragment, Set<string>>,
  previous?: VoxelRuntime,
) {
  const changes = voxelChanges(previous);
  const plans = new Map<VoxelResident, Uint8Array[]>();
  for (const r of residents)
    if (r.placements)
      plans.set(
        r,
        r.placements.map((transform, i) => {
          const supports = new Set<string>();
          for (const f of cover.selected.get(r.placed![i]!.id) ?? [])
            for (const key of carriers.get(f)!) supports.add(key);
          const plan = voxelPlan(
            runtime,
            [r],
            cover.views.get(transform)!,
            cover.keys,
            changes.get(transform.getBigUint64(0, true)),
            supports,
          );
          if (!cover.selected.get(r.placed![i]!.id)?.length)
            for (let j = 0; j < plan.length; j++) plan[j] = Math.min(1, plan[j]!);
          return plan;
        }),
      );
  // The last call installs the terrain insertion halo for replay.
  const terrain = residents.filter((r) => r.tile);
  const baked = voxelPlan(runtime, terrain, cover, cover.keys, changes.get(0n));
  let offset = 0;
  for (const r of terrain) {
    plans.set(r, [baked.subarray(offset, offset + r.directory.bricks.length)]);
    offset += r.directory.bricks.length;
  }
  return residents.map((input) => voxelSlices(input, plans.get(input)!, cover));
}

function voxelPlan(
  runtime: VoxelRuntime,
  leaves: readonly VoxelResident[],
  { eye, ahead, visible }: Pick<VoxelCover, 'eye' | 'ahead' | 'visible'>,
  keys: Set<string>,
  edited = new Map<string, VoxelPoint>(),
  supports?: Set<string>,
) {
  const count = leaves.reduce((n, r) => n + r.directory.bricks.length, 0);
  const ground = leaves[0]?.tile;
  const prefix = ground ? leaves.length : 0;
  const bytes = new Uint8Array(13 * (count + prefix + edited.size));
  const view = new DataView(bytes.buffer);
  const write = (index: number, at: VoxelPoint, flags: number) => {
    for (let i = 0; i < 3; i++) view.setInt32(index * 13 + 4 * i, at[i]!, true);
    bytes[index * 13 + 12] = flags;
  };
  let cursor = prefix;
  const near = (at: VoxelPoint, point: VoxelPoint) =>
    at.every((v, i) => Math.abs(v - point[i]!) <= 1);
  for (const [index, r] of leaves.entries()) {
    const active = !!r.tile && keys.has(regionalTileKey(0, r.tile.x, r.tile.z));
    if (r.tile) write(index, [r.tile.x, r.tile.side, r.tile.z], 16 | Number(active));
    for (const { at, solid } of r.directory.bricks) {
      const changed = edited.size > 0 && edited.delete(at.join());
      const reachable =
        supports?.has(at.join()) ||
        near(at, eye) ||
        (ahead && near(at, ahead)) ||
        (active && changed);
      write(
        cursor++,
        at,
        Number(visible.has(at)) |
          (Number(reachable) << 1) |
          (Number(solid) << 2) |
          (Number(changed) << 3),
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
    write(cursor++, at, 32 | 8 | (keys.has(key) ? 2 : 0));
  }
  const abi = voxelInput(runtime.abi, bytes.subarray(0, cursor * 13));
  const start = voxelResult(abi.demand(...eye));
  return new Uint8Array(abi.memory.buffer, start, count).slice();
}

function voxelSlices(input: VoxelResident, demands: Uint8Array[], cover: VoxelCover) {
  const { directory } = input;
  const ids = new Set<number>();
  const selected = new Set<number>();
  const fragments = new Set<RegionalFragment>();
  for (const i of (input.placements ?? []).keys()) {
    const rows = cover.selected.get(input.placed![i]!.id) ?? [];
    for (const f of rows) {
      fragments.add(f);
    }
  }
  for (const [i, { palette, grid, light }] of directory.bricks.entries()) {
    ids.add(palette);
    if (!demands.some((d) => d[i])) continue;
    selected.add(i);
    ids.add(grid);
    ids.add(light);
  }

  return { input, demands, ids, selected, fragments: [...fragments] };
}
function bindVoxelDirectory(
  bricks: VoxelBrick[],
  runtime: VoxelRuntime,
  arena: VoxelArena,
  mapping: Map<number, Uint16Array>,
) {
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
      brick.demand
        ? voxelTileBytes(brick, mapping.get(brick.palette)!)
        : new Uint8Array(
            brick.transform.buffer,
            brick.transform.byteOffset,
            brick.transform.byteLength,
          ),
      brick.frame.id,
      brick.demand,
      brick.demand ? brick.section.slice(brick.light).byteLength : 0,
      brick.section.directory.size,
    );
    arena.add(brick);
  }
}
async function voxelPlacementTrims(
  input: VoxelResident,
  section: VoxelSection,
  models: VoxelModels,
  cover: VoxelCover,
  demands: Uint8Array[],
  sources: VoxelMount['sources'],
) {
  const { directory } = input;
  const trims = new Map<DataView, { source: VoxelTrimSource; at: VoxelPoint }>();
  const shared = new Map<string, VoxelTrimSource | undefined>();
  for (const [i, transform] of (input.placements ?? []).entries()) {
    const rows = cover.selected.get(input.placed![i]!.id) ?? [];
    if (!rows.length) continue;
    const first = directory.bricks.find((_, index) => demands[i]![index] === 2);
    const key = JSON.stringify([first?.at, rows.map((f) => f.id)]);
    if (!shared.has(key))
      shared.set(
        key,
        await voxelTrims(
          directory,
          section.trim,
          models,
          rows,
          first?.at,
          sources.get(transform.getBigUint64(0, true))?.design,
        ),
      );
    const source = shared.get(key);
    if (source) trims.set(transform, { source, at: first!.at });
  }
  return trims;
}
async function openVoxelRegion(
  module: BufferSource,
  generation: VoxelGeneration,
  mount: VoxelMount,
  residents: readonly VoxelResident[],
  cover: VoxelCover,
  models: VoxelModels,
  signal: AbortSignal,
  previous?: VoxelRuntime,
) {
  const faces: VoxelFace[] = [],
    rows: VoxelBlockRow[] = [],
    bricks: VoxelBrick[] = [];
  const mapping = new Map<number, Uint16Array>();
  const links = new Map<string, VoxelPaletteLink[]>();
  const arena = new VoxelArena(mount, faces);
  let owned: VoxelRuntime | VoxelArena = arena;
  try {
    const runtime = new VoxelRuntime(module, generation, arena);
    owned = runtime;
    const terrain = new Set<number>(),
      archetype = new Set<number>();
    const ordered = [...residents].sort(voxelSectionOrder);
    const { carriers, slices } = await voxelSupports(ordered, cover, signal);
    const inputs = voxelDemand(runtime, ordered, cover, carriers, previous);
    const held: (DataView | undefined)[][] = [];
    await readRegionalInputs(
      inputs,
      signal,
      ({ input, ids }) => regionalVoxelBytes(input.directory, ids),
      ({ input, ids }, scope) => input.fetch(ids, scope),
      async ({ input, demands, selected, fragments }, data) => {
        const { directory } = input;
        for (const { transform } of directory.placements ?? [])
          data[transform] = input.transforms![transform];
        for (const f of fragments) data[f.trim!] = slices.get(f)!;
        held.push(data);
        checkVoxel(mount.current());
        const section = readVoxelRecords(
          runtime.abi,
          { directory, selected, data, fragments },
          input.layers,
          input.tile,
          faces.length,
        );
        const layers = input.tile ? terrain : archetype;
        for (const palette of section.palettes.values())
          for (const layer of palette.layers) layers.add(layer);
        voxelCatalog(section, faces, rows, links, mapping);
        const trims = await voxelPlacementTrims(
          input,
          section,
          models,
          cover,
          demands,
          mount.sources,
        );
        voxelBricks(runtime, input, section, bricks, arena, demands, trims);
      },
    );
    const blocks = linkVoxelBlocks(runtime, rows, links, generation.blocks ?? []);
    bindVoxelDirectory(bricks, runtime, arena, mapping);
    for (const data of held) data.length = 0;
    // Any linked state can enter a drawable brick through a synchronous edit.
    if (bricks.some((brick) => brick.demand === 2))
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
export { absoluteVoxelCell, openVoxelRegion, voxelCover };
export type { VoxelCover, VoxelSight };
