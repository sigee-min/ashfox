import type {
  SpatialBox,
  SpatialInstance,
  SpatialPoint,
  SpatialSweep,
} from '../../../spec/spatial';
import { regionalChunkKey } from '../../../spec/regionalIndex';
import { absoluteVoxelCell, type openVoxelRegion } from './region';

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

class VoxelContacts {
  fixturesChanged = false;
  private readonly supports = new Map<string, string[]>();
  private readonly touched = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly changes = new Map<string, VoxelContact[]>();
  private readonly columns = new Map<string, Map<number, boolean>>();
  constructor(
    private readonly linked: Awaited<ReturnType<typeof openVoxelRegion>>,
    private readonly names: ReadonlyMap<bigint, string>,
    private readonly hidden: Set<string>,
    private readonly side: number,
    private readonly floor: number,
  ) {
    const known = new Set<bigint>();
    for (const { frame, section } of linked.bricks) {
      if (!frame.id || known.has(frame.id)) continue;
      known.add(frame.id);
      for (const { cell, prop } of section.directory.anchors ?? []) {
        const key = frame.id + '/' + cell.join();
        const list = this.supports.get(key) ?? [];
        list.push(JSON.stringify([names.get(frame.id)!, prop]));
        this.supports.set(key, list);
      }
    }
  }
  covers(
    { bounds: { min, max }, direction, travel, count, radius }: SpatialSweep,
    meters: number,
    stop: number,
  ) {
    return this.linked.runtime.abi.known(
      min[0] / meters,
      min[1] / meters,
      min[2] / meters,
      max[0] / meters,
      max[1] / meters,
      max[2] / meters,
      (direction[0] * travel) / meters,
      (direction[1] * travel) / meters,
      (direction[2] * travel) / meters,
      count !== 1 || radius > 0,
      stop,
    );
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
  refresh(owners: ReadonlyMap<bigint, number>) {
    this.fixturesChanged = this.removed.size > 0 || this.hidden.size > 0;
    this.hidden.clear();
    this.touched.clear();
    for (const id of this.changes.keys()) this.touched.add(id);
    this.removed.clear();
    const prior = new Map(this.changes);
    this.changes.clear();
    this.columns.clear();
    const { runtime, bricks, blocks } = this.linked;
    const { world, cells } = runtime.save();
    for (const {
      placement,
      before,
      after,
      cell: [x, y, z],
    } of cells) {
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
      const layer = placement ? 'structure' : 'terrain';
      const at = { tile, x, y, z };
      const value = runtime.sample(at);
      const boxes: SpatialBox[] =
        value === undefined
          ? (prior.get(id)?.find((c) => c.origin.every((v, i) => v === origin[i]))?.boxes ?? [])
          : [];
      const state = blocks[(value ?? 0) - 1];
      if (placement && before) this.detach(placement, id, [x, y, z], before, after);
      if (state) this.boxes(at, state, boxes, origin, layer);
      const changes = this.changes.get(id) ?? [];
      changes.push({ origin, layer, boxes });
      this.changes.set(id, changes);
      const [wx, , wz] = absoluteVoxelCell(bricks[tile]!, [x, y, z]);
      this.extendColumn(wx + ',' + wz, placement, y, after);
    }
  }
  private detach(
    placement: bigint,
    id: string,
    cell: SpatialPoint,
    before: string,
    after?: string,
  ) {
    if (before === after) return;
    for (const prop of this.supports.get(placement + '/' + cell.join()) ?? [])
      this.hidden.add(prop);
    const { blocks, runtime } = this.linked;
    const emits = (material: string) => blocks[runtime.ids.get(material)! - 1]!.emission;
    if (emits(before) && !(after && emits(after)))
      this.removed.add(id + '/light_' + cell.join('_'));
    this.fixturesChanged ||= this.hidden.size > 0 || this.removed.size > 0;
  }
  private extendColumn(key: string, placement: bigint, y: number, after?: string) {
    let changes = this.columns.get(key);
    if (!changes) this.columns.set(key, (changes = new Map()));
    if (!placement) changes.set(y, !!after);
  }
  affects(data: readonly SpatialInstance[]) {
    return (
      this.fixturesChanged || data.some(({ id }) => this.touched.has(id) || this.changes.has(id))
    );
  }
  active(id: string, member: { id: string; prop?: number }) {
    return member.prop === undefined
      ? !this.removed.has(id + '/' + member.id)
      : !this.hidden.has(JSON.stringify([id, member.prop]));
  }
  instances(data: readonly SpatialInstance[]) {
    return data.flatMap((item) => {
      if (this.hidden.has(item.id)) return [];
      const changes = this.changes.get(item.id);
      if (!changes) return [item];
      let boxes = item.body.boxes;
      for (const change of changes) boxes = boxes.flatMap((box) => cutVoxelContact(box, change));
      boxes = boxes.concat(changes.flatMap((change) => change.boxes));
      return [{ ...item, body: { ...item.body, boxes } }];
    });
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
      if (changed.size) {
        while (changed.get(Math.ceil(foot))) foot = Math.ceil(foot) + 1;
        const start = foot + 0.25;
        const hit = trace(start, Math.min(this.floor, foot - 1) - start);
        if (hit == null) return { ticks: null, walkable: hit === null ? false : undefined };
        foot = hit;
      }
      const roof = trace(foot + 0.001, 2);
      return {
        ticks: roof === undefined ? null : Math.round(foot * 2),
        walkable: roof === undefined ? undefined : roof === null,
      };
    };
    return { ...probe(ticks), probe, changes: changed, trace };
  }
}
export { VoxelContacts };
