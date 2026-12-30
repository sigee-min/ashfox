import { fixtureOwners, lightOwnerId, type FixtureOwners } from '../regionalSource';
import type { SpatialBox, SpatialInstance, SpatialPoint } from '../../../spec/spatial';
import {
  effectiveOpening,
  type RegionalArchetype,
  type RegionalLight,
  type RegionalHeader,
  type RegionalPlacement,
  type Box16,
  regionalChunkKey,
} from '../../../spec/regionalIndex';
import type { RegionalCell } from '../../../spec/regionalMovement';
import type { VoxelDeltaCell } from './runtime';
import { absoluteVoxelCell, type openVoxelData } from './resident';

interface VoxelContact {
  origin: SpatialPoint;
  layer: 'terrain' | 'structure';
  boxes: SpatialBox[];
}

// Cut one cell from merged rest boxes. Each split preserves the untouched
// faces on either side. Moving parts, props, bridges and water own separate shapes.
function cutVoxelContact(box: SpatialBox, { origin, layer }: VoxelContact): SpatialBox[] {
  if (box[0] !== layer) return [box];
  if (box[8] !== undefined) return box[8] === 'cell/' + origin.join('/') ? [] : [box];
  const min = [box[2], box[3], box[4]],
    max = [box[5], box[6], box[7]];
  if (origin.some((n, i) => min[i]! >= n + 16 || max[i]! <= n)) return [box];
  const pieces: SpatialBox[] = [];
  const piece = () =>
    pieces.push([layer, box[1], min[0]!, min[1]!, min[2]!, max[0]!, max[1]!, max[2]!]);
  for (let i = 0; i < 3; i++) {
    const low = origin[i]!,
      high = low + 16;
    const a = min[i]!,
      b = max[i]!;
    if (a < low) {
      max[i] = low;
      piece();
      max[i] = b;
      min[i] = low;
    }
    if (b > high) {
      const left = min[i]!;
      min[i] = high;
      piece();
      min[i] = left;
      max[i] = high;
    }
  }
  return pieces;
}

export interface RegionalCellRows {
  values: number[];
  casters?: Map<number, FixtureOwners>;
}

class VoxelFixtures {
  batches = new Map<string, Map<number, RegionalCellRows>>();
  lamps = new Map<string, number[]>();
  openings = new Map<string, Box16[]>();
  samples: [number[], number, number, number][] = [];
}
class VoxelContacts {
  fixturesChanged = false;
  private pending = new VoxelFixtures();
  private visible = this.pending;
  private readonly excluded = new Set<string>();
  private detached: ReadonlySet<string> = new Set();
  get batches() {
    return this.visible.batches;
  }
  // Proxies serve committed queries immediately. Swap their render data only
  // with the matching page and fixture lighting.
  publish() {
    this.visible = this.pending;
    for (const [row, at, tile, index] of this.visible.samples)
      row[at] = row[at]! | (this.runtime.modelLight(tile, index) << 8);
    this.visible.samples.length = 0;
    this.designs.clear();
    this.lost = this.detached;
    this.removed.clear();
    for (const id of this.excluded) this.removed.add(id);
  }
  private readonly proxies = new Map<string, SpatialBox[]>();
  private readonly designs = new Map<string, RegionalArchetype>();
  private readonly scales = new Map<string, { power: number; scale: number }>();
  private readonly kinds: Map<string, number>;
  private readonly touched = new Set<string>();
  private changes = new Map<string, Map<string, VoxelContact>>();
  private terrainTile?: number;
  private readonly columns = new Map<string, Map<number, boolean>>();
  constructor(
    private readonly linked: Awaited<ReturnType<typeof openVoxelData>>,
    private readonly names: ReadonlyMap<bigint, string>,
    private readonly order: readonly RegionalPlacement[],
    private readonly header: RegionalHeader,
    private readonly side: number,
    private readonly floor: number,
    private readonly removed: Set<string>,
  ) {
    this.kinds = new Map(header.archetypes.map((a, i) => [a.id, i]));
  }
  private readModels(world: string) {
    const { runtime } = this.linked;
    this.pending = new VoxelFixtures();
    this.proxies.clear();
    for (let tile = 0; ; tile++) {
      const offset = runtime.abi.model_page(tile);
      if (offset < 0) break;
      if (!offset) continue;
      this.readModelPage(world, tile, offset);
    }
    this.fixturesChanged ||= this.proxies.size > 0;
  }
  private readModelPage(world: string, tile: number, offset: number) {
    const { bricks, blocks, runtime } = this.linked;
    const meters = this.header.blockMeters;
    const frame = bricks[tile]?.frame;
    const owner = frame?.id ? this.names.get(frame.id)! : '';
    if (this.detached.has(owner)) return;
    const yaw = frame?.yaw ?? 0;
    const cells = new Uint16Array(runtime.abi.memory.buffer, offset, 4096);
    const group = this.pending.batches.get(owner) ?? new Map<number, RegionalCellRows>();
    this.pending.batches.set(owner, group);
    const [ox, oy, oz] = [
      runtime.output[10]! * 16,
      runtime.output[11]! * 16,
      runtime.output[12]! * 16,
    ];
    for (let i = 0; i < cells.length; i++) {
      const value = blocks[cells[i]! - 1];
      if (!value || !('block' in value)) continue;
      const key = this.kinds.get(value.name);
      if (key === undefined) throw new Error('Missing block archetype ' + value.name);
      const x = ox + (i & 15),
        z = oz + ((i >> 4) & 15),
        y = oy + (i >> 8);
      let wx = x + 0.5,
        wz = z + 0.5;
      for (let n = 0; n < yaw; n++) [wx, wz] = [-wz, wx];
      let batch = group.get(key);
      if (!batch) group.set(key, (batch = { values: [] }));
      const off = value.states?.parts.length === 0 && value.bits < 4 ? 64 : 0;
      this.pending.samples.push([batch.values, batch.values.length + 3, tile, i]);
      batch.values.push(
        (wx + (frame?.x ?? 0)) * meters,
        (y + (frame?.y ?? 0) * 0.5) * meters,
        (wz + (frame?.z ?? 0)) * meters,
        (value.bits & 60) | ((value.bits + yaw) & 3) | off,
      );
      this.recordLamp(batch, owner, key, x, y, z, value.bits | off);
      this.modelBoxes(world, tile, owner, x, y, z, value);
    }
  }
  private recordLamp(
    batch: RegionalCellRows,
    owner: string,
    key: number,
    x: number,
    y: number,
    z: number,
    bits: number,
  ) {
    const heads = this.header.archetypes[key]!.lights;
    if (heads?.length) {
      (batch.casters ??= new Map()).set(
        batch.values.length / 4 - 1,
        fixtureOwners(lightOwnerId(owner, [x, y, z].join('/')), heads),
      );
      let lamps = this.pending.lamps.get(owner);
      if (!lamps) this.pending.lamps.set(owner, (lamps = []));
      lamps.push(key, x, y, z, bits);
    }
  }
  private modelBoxes(
    world: string,
    tile: number,
    owner: string,
    x: number,
    y: number,
    z: number,
    value: { material: string; layer: number },
  ) {
    const tx = Math.floor(x / this.side),
      tz = Math.floor(z / this.side);
    const id = owner || regionalChunkKey(world, { level: 0, x: tx, z: tz });
    const boxes = this.proxies.get(id) ?? [];
    this.proxies.set(id, boxes);
    const { size, originY } = this.linked.bricks[tile]?.section.directory ?? {};
    const dx = size ? -size[0] / 2 : -tx * this.side,
      dy = originY ?? 0,
      dz = size ? -size[2] / 2 : -tz * this.side;
    const start = boxes.length;
    this.boxes(
      { tile, x, y, z },
      value,
      boxes,
      [(x + dx) * 16, (y + dy) * 16, (z + dz) * 16],
      owner ? 'structure' : 'terrain',
    );
    if (!owner) return;
    const openings = this.pending.openings.get(owner) ?? [];
    this.pending.openings.set(owner, openings);
    for (let i = start; i < boxes.length; i++) {
      const [, , a, b, c, u, v, w] = boxes[i]!;
      openings.push([a - dx * 16, b - dy * 16, c - dz * 16, u - dx * 16, v - dy * 16, w - dz * 16]);
    }
  }
  private cavityLightScale(key: string, clear: Box16, power: number) {
    const cached = this.scales.get(key);
    if (cached?.power === power) return cached.scale;
    const [x, y, z, u, v, w] = clear;
    const a = Math.max(1, (u - x) / 16),
      b = Math.max(1, (v - y) / 16),
      c = Math.max(1, (w - z) / 16);
    const scale = Math.min(1, (28 * ((a * b * c) / (a * b + a * c + b * c)) ** 2) / power);
    this.scales.set(key, { power, scale });
    return scale;
  }
  design(id: string, base: RegionalArchetype) {
    const cached = this.designs.get(id);
    if (cached) return cached;
    const inside = base.interior;
    if (!inside) return base;
    const boxes = this.visible.openings.get(id) ?? [];
    const rooms = inside.rooms.map((room) => ({
      ...room,
      openings: room.openings.map((o) => effectiveOpening(o, boxes)),
    }));
    const lights = this.lights(id, { ...inside, rooms }, base.lights);
    const design = { ...base, interior: { ...inside, rooms }, lights };
    this.designs.set(id, design);
    return design;
  }
  lights(
    id: string,
    inside?: RegionalArchetype['interior'],
    sources: readonly RegionalLight[] = [],
  ) {
    const lights = [...sources];
    const [ox, oy, oz] = inside?.origin ?? [0, 0, 0];
    const rows = this.visible.lamps.get(id) ?? [];
    const off = new Set<number>();
    for (let i = 0; i < rows.length; i += 5) {
      const x = rows[i + 1]!,
        y = rows[i + 2]!,
        z = rows[i + 3]!,
        bits = rows[i + 4]!;
      const room = inside?.rooms.find(
        ({ clear: [a, b, c, u, v, w] }) =>
          x * 16 >= a && x * 16 < u && y * 16 >= b && y * 16 < v && z * 16 >= c && z * 16 < w,
      );
      const enclosure = room && {
        min: [ox + room.clear[0] / 16, oy + room.clear[1] / 16, oz + room.clear[2] / 16] as const,
        max: [ox + room.clear[3] / 16, oy + room.clear[4] / 16, oz + room.clear[5] / 16] as const,
      };
      for (const lamp of this.header.archetypes[rows[i]!]!.lights!) {
        let [dx, dy, dz] = lamp.position;
        for (let turn = 0; turn < (bits & 3); turn++) [dx, dz] = [-dz, dx];
        if (bits & 64) off.add(lights.length);
        lights.push({
          ...lamp,
          id: lightOwnerId([x, y, z].join('/'), lamp.id),
          position: [ox + x + 0.5 + dx, oy + y + dy, oz + z + 0.5 + dz],
          room: room?.id,
          enclosure,
        });
      }
    }
    this.scaleRooms(id, inside, lights, sources.length);
    return lights.filter((_, i) => !off.has(i));
  }
  private scaleRooms(
    id: string,
    inside: RegionalArchetype['interior'],
    lights: RegionalLight[],
    fixed: number,
  ) {
    for (const room of inside?.rooms ?? []) {
      let power = 0;
      const slots: number[] = [];
      for (let i = 0; i < lights.length; i++) {
        const light = lights[i]!;
        if (light.room !== room.id || (i < fixed && !room.emitters.some((e) => e.id === light.id)))
          continue;
        slots.push(i);
        power += light.intensity;
      }
      if (!power) continue;
      const scale = this.cavityLightScale(id + '/' + room.id, room.clear, power);
      for (const i of slots) lights[i] = { ...lights[i]!, intensity: lights[i]!.intensity * scale };
    }
  }
  get runtime() {
    return this.linked.runtime;
  }
  private boxes(
    at: { tile: number; x: number; y: number; z: number },
    state: { material: string; layer: number },
    boxes: SpatialBox[],
    origin: SpatialPoint,
    layer: VoxelContact['layer'],
  ) {
    for (let i = 0; ; i++) {
      const b = this.linked.runtime.bounds(at, i);
      if (!b) break;
      boxes.push([
        layer,
        layer === 'structure' ? state.material : state.layer,
        origin[0] + b[0]! * 16,
        origin[1] + b[1]! * 16,
        origin[2] + b[2]! * 16,
        origin[0] + b[3]! * 16,
        origin[1] + b[4]! * 16,
        origin[2] + b[5]! * 16,
      ]);
    }
  }
  // Committed absences survive page eviction. Rebuild from the full cut on restore or cover change.
  private readonly absent = new Set<string>();
  lost: ReadonlySet<string> = new Set();
  private resolveLoss() {
    const next = new Set<string>();
    if (this.absent.size)
      for (const { support, id } of this.order) {
        if (
          support.mode === 'contact' &&
          support.cells.every((cell) => next.has(cell[0]) || this.absent.has(cell.join('/')))
        )
          next.add(id);
      }
    return next;
  }
  private attachments(cells: readonly VoxelDeltaCell[], reset: boolean) {
    const { absent, detached: lost, names } = this;
    if (reset) absent.clear();
    for (const { placement, cell, after, before } of cells) {
      const key = (placement ? names.get(placement)! : '') + '/' + cell.join('/');
      if (after || after === before) absent.delete(key);
      else absent.add(key);
    }
    if (!absent.size && !lost.size) return;
    const next = this.resolveLoss();
    const removed = [...lost].filter((id) => !next.has(id));
    const added = [...next].filter((id) => !lost.has(id));
    if (!reset && !removed.length && !added.length) return;
    for (const id of removed) this.touched.add(id);
    for (const id of added) this.touched.add(id);
    const changed = new Map<bigint, boolean>();
    for (const [key, id] of names)
      if (lost.has(id) !== next.has(id) || (reset && next.has(id))) changed.set(key, !next.has(id));
    if (changed.size) this.linked.runtime.supportChanged(changed);
    this.detached = next;
  }
  refresh(owners: ReadonlyMap<bigint, number>, streaming: boolean) {
    this.terrainTile = owners.get(0n);
    this.fixturesChanged = this.columns.size > 0 || this.proxies.size > 0;
    this.touched.clear();
    const prior = this.changes;
    if (streaming) {
      for (const id of prior.keys()) this.touched.add(id);
      for (const id of this.proxies.keys()) this.touched.add(id);
      this.excluded.clear();
      this.changes = new Map();
      this.columns.clear();
    }
    const { world, cells } = this.linked.runtime.save(!streaming);
    this.attachments(cells, streaming);
    this.readModels(world);
    if (streaming) for (const id of this.proxies.keys()) this.touched.add(id);
    for (const row of cells) this.updateCell(world, owners, prior, row);
    if (!this.runtime.pendingProjection) this.publish();
  }
  private updateCell(
    world: string,
    owners: ReadonlyMap<bigint, number>,
    prior: VoxelContacts['changes'],
    { placement, before, after, cell }: VoxelDeltaCell,
  ) {
    const { runtime, bricks, blocks } = this.linked;
    const [x, y, z] = cell;
    const tile = owners.get(placement)!;
    const { size, originY } = bricks[tile]!.section.directory;
    const tx = Math.floor(x / this.side),
      tz = Math.floor(z / this.side);
    const id = placement
      ? this.names.get(placement)!
      : regionalChunkKey(world, { level: 0, x: tx, z: tz });
    const origin: SpatialPoint = size
      ? [(x - size[0] / 2) * 16, (y + originY!) * 16, (z - size[2] / 2) * 16]
      : [(x - tx * this.side) * 16, y * 16, (z - tz * this.side) * 16];
    const key = cell.join('_');
    const brick = bricks[tile]!;
    const [wx, , wz] = absoluteVoxelCell(brick, cell);
    const column = wx + ',' + wz;
    const tick = 2 * y + brick.frame.y;
    const changes = this.changes.get(id) ?? new Map<string, VoxelContact>();
    this.fixturesChanged = true;
    this.touched.add(id);
    this.excluded.delete(id + '/light_' + key);
    if (before === after) {
      changes.delete(key);
      if (!changes.size) this.changes.delete(id);
      const values = this.columns.get(column);
      values?.delete(tick);
      if (!values?.size) this.columns.delete(column);
      return;
    }
    const layer = placement ? 'structure' : 'terrain';
    const at = { tile, x, y, z };
    const value = runtime.sample(at);
    const boxes = value === undefined ? (prior.get(id)?.get(key)?.boxes ?? []) : [];
    const state = blocks[(value ?? 0) - 1];
    if (placement && before) this.excluded.add(id + '/light_' + key);
    if (state && !('block' in state)) this.boxes(at, state, boxes, origin, layer);
    changes.set(key, { origin, layer, boxes });
    this.changes.set(id, changes);
    this.extendColumn(column, tick, value !== undefined && this.supports(at));
  }
  private supports(at: { tile: number; x: number; y: number; z: number }) {
    const b = this.linked.runtime.bounds(at, 0);
    return !!b && b[0]! <= 0.5 && b[3]! > 0.5 && b[2]! <= 0.5 && b[5]! > 0.5;
  }
  private extendColumn(key: string, y: number, after: boolean) {
    let changes = this.columns.get(key);
    if (!changes) this.columns.set(key, (changes = new Map()));
    changes.set(y, after);
  }
  affects(data: readonly SpatialInstance[]) {
    return data.some(({ id }) => this.touched.has(id));
  }
  active(id: string, member: { id: string; prop?: number }) {
    return !this.lost.has(id) && !this.removed.has(id + '/' + member.id);
  }
  instances(data: readonly SpatialInstance[]) {
    return data
      .filter((item) => !this.detached.has(item.id))
      .map((item) => {
        const changes = this.changes.get(item.id)?.values(),
          proxies = this.proxies.get(item.id);
        if (!changes && !proxies) return item;
        const rows = Array.from(changes ?? []);
        let boxes = item.body.boxes;
        for (const change of rows) boxes = boxes.flatMap((box) => cutVoxelContact(box, change));
        return {
          ...item,
          body: {
            ...item.body,
            boxes: boxes.concat(
              rows.flatMap((c) => c.boxes),
              proxies ?? [],
            ),
          },
        };
      });
  }
  // Sweep at the higher support so both cells share the full headroom.
  crossing([x, z, a]: RegionalCell, [u, v, b]: RegionalCell) {
    const foot = Math.max(a, b) * 0.5;
    const hit = this.linked.runtime.trace(
      [x + 0.25, foot + 0.001, z + 0.25],
      [x + 0.75, foot + 1.999, z + 0.75],
      [u - x, 0, v - z],
      1,
    );
    return hit === undefined ? undefined : !hit;
  }
  // The height sidecar is the highest terrain span. Only edited columns
  // need a bounded scan of resident terrain above the lamp's own cell.
  sheltered(x: number, y: number, z: number, top: number) {
    const changes = this.columns.get(x + ',' + z);
    const tile = this.terrainTile;
    if (!changes || tile === undefined) return top > y;
    const start = Math.floor(y) + 1;
    for (const [tick, solid] of changes)
      if (solid && tick >= 2 * start && this.supports({ tile, x, y: Math.floor(tick / 2), z }))
        return true;
    for (let row = Math.ceil(top) - 1; row >= start; row--) {
      if (this.supports({ tile, x, y: row, z })) return true;
    }
    return false;
  }
  column(x: number, z: number, ticks: number) {
    const changed = this.columns.get(x + ',' + z);
    if (changed === undefined) return;
    const { runtime } = this.linked;
    const trace = (y: number, dy: number) => {
      const hit = runtime.trace([x + 0.5, y, z + 0.5], undefined, [0, dy, 0], 1);
      return hit === undefined ? undefined : hit ? y + runtime.output[4]! * dy : null;
    };
    // Only a contiguous stack of added blocks can lift the baked support.
    // A disconnected addition is a new floor, never the road through an arch.
    const probe = (base: number) => {
      let foot = base / 2;
      while (changed.get(2 * foot) || changed.get(2 * Math.ceil(foot)))
        foot = (changed.get(2 * foot) ? foot : Math.ceil(foot)) + 1;
      const start = foot + 0.25;
      const hit = trace(start, Math.min(this.floor, foot - 1) - start);
      if (hit == null) return { ticks: null, walkable: hit === null ? false : undefined };
      foot = hit;
      const roof = trace(foot + 0.001, 1.998);
      return {
        ticks: roof === undefined ? null : Math.round(foot * 2),
        walkable: roof === undefined ? undefined : roof === null,
      };
    };
    return { ...probe(ticks), probe, changes: changed, trace };
  }
}
export { VoxelContacts };
