import type {
  BlockCue,
  RevisionListener,
  BlockEdit,
  VoxelOccupant,
  VoxelResult,
} from '../../../spec/gameplay/edits';
import type { RegionalRevision } from '../../../spec/regionalIndex';
import { DeltaError, deltaRequire } from '../gameplay/delta/codec';
import { readVoxelCut, voxelProjection } from '../gameplay/delta';
import type { RegionalSpatial } from '../spatial/regional';
import type { VoxelContacts } from './contacts';
import type { VoxelPoint } from './runtime';
import { absoluteVoxelCell, type openVoxelRegion } from './region';

type LinkedVoxels = Awaited<ReturnType<typeof openVoxelRegion>>;
type VoxelOwner = LinkedVoxels['bricks'][number];

function localVoxelCell({ frame, section }: VoxelOwner, cell: VoxelPoint): VoxelPoint | undefined {
  let x = cell[0] - frame.x,
    z = cell[2] - frame.z;
  const y = cell[1] - Math.floor(frame.y / 2);
  for (let i = 0; i < frame.yaw; i++) [x, z] = [z, -1 - x];
  const size = section.directory.size!;
  if (x >= 0 && y >= 0 && z >= 0 && x < size[0] && y < size[1] && z < size[2]) return [x, y, z];
  return undefined;
}
class VoxelOperations {
  private readonly owners = new Map<bigint, number>();
  private readonly listeners = new Set<RevisionListener>();
  private publishing = false;
  constructor(
    private readonly linked: LinkedVoxels,
    private readonly spatial: RegionalSpatial,
    private readonly meters: number,
    private readonly contacts: VoxelContacts,
  ) {
    linked.bricks.forEach(({ frame }, i) => {
      if (!this.owners.has(frame.id)) this.owners.set(frame.id, i);
    });
  }
  reindex() {
    this.contacts.refresh(this.owners);
    this.spatial.reindex(this.contacts);
  }
  subscribe(listener: RevisionListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private address(point: VoxelPoint) {
    deltaRequire(point.length === 3 && point.every(Number.isInteger));
    let tile = this.owners.get(0n),
      cell = point,
      placement = 0n;
    for (const [id, i] of this.owners) {
      if (!id) continue;
      const local = localVoxelCell(this.linked.bricks[i]!, point);
      if (!local) continue;
      deltaRequire(!placement);
      tile = i;
      placement = id;
      cell = local;
    }
    deltaRequire(tile !== undefined, 'unavailable');
    return { tile, placement, cell };
  }
  save() {
    const { world, digest, revision, cells } = this.linked.runtime.save();
    return voxelProjection({
      world,
      baseDigest: digest,
      revision,
      cells: cells.map(({ placement, cell, blockId, facing, state }) => ({
        cell: absoluteVoxelCell(this.linked.bricks[this.owners.get(placement)!]!, cell),
        blockId,
        facing,
        state,
      })),
    });
  }
  blockId(name: string) {
    return this.linked.runtime.definitions.get(name);
  }
  private edit(changes: readonly BlockEdit[], cues: BlockCue[]) {
    const { runtime } = this.linked;
    deltaRequire(changes.length > 0);
    return changes.map(({ cell, blockId, facing, state }) => {
      const {
        tile,
        cell: [x, y, z],
      } = this.address(cell);
      const at = { tile, x, y, z };
      const before = runtime.sample(at);
      deltaRequire(before !== undefined, 'unavailable');
      deltaRequire(
        Number.isInteger(blockId) &&
          blockId >= 0 &&
          blockId <= 65535 &&
          Number.isInteger(facing) &&
          facing >= 0 &&
          facing < 4 &&
          Number.isInteger(state) &&
          state >= 0 &&
          state < 16,
      );
      const old = this.linked.blocks[before - 1];
      if (old && 'block' in old && this.blockId(old.name) === blockId) {
        const from = runtime.output[3]!;
        const edge = old.states?.transitions.find((e) => e.from === from && e.to === state);
        for (const cue of edge?.cues ?? []) cues.push({ cell: [...cell], ...cue });
      }
      const after = runtime.abi.resolve(blockId, facing, state);
      deltaRequire(after >= 0);
      return { ...at, before, after };
    });
  }
  private cut(bytes: Uint8Array) {
    const { world, baseDigest, revision, cells } = readVoxelCut(bytes);
    deltaRequire(
      world === this.spatial.revision.world && baseDigest === this.spatial.revision.baseDigest,
      'stale',
    );
    const rows = cells.map(({ cell, ...value }) => ({
      ...this.address(cell),
      ...value,
    }));
    rows.sort((a, b) =>
      a.placement === b.placement
        ? a.cell[0] - b.cell[0] || a.cell[1] - b.cell[1] || a.cell[2] - b.cell[2]
        : a.placement < b.placement
          ? -1
          : 1,
    );
    return { world, digest: baseDigest, revision, cells: rows };
  }
  submit(
    expected: RegionalRevision,
    input: Uint8Array | readonly BlockEdit[],
    occupants: readonly VoxelOccupant[] = [],
  ): VoxelResult {
    const r = this.spatial.revision;
    if (
      !expected ||
      expected.world !== r.world ||
      expected.baseDigest !== r.baseDigest ||
      expected.generation !== r.generation ||
      expected.revision !== r.revision
    )
      return { failure: 'stale' };
    if (this.publishing) return { failure: 'busy' };
    try {
      this.spatial.writable();
    } catch {
      return { failure: 'busy' };
    }
    const { runtime } = this.linked;
    const cues: BlockCue[] = [];
    const scale = ([x, y, z]: VoxelPoint): VoxelPoint => [
      x / this.meters,
      y / this.meters,
      z / this.meters,
    ];
    try {
      const bounds = occupants.map(({ min, max }) => ({ min: scale(min), max: scale(max) }));
      const ok =
        input instanceof Uint8Array
          ? runtime.restore(r.revision, this.cut(input), bounds)
          : runtime.edit(r.revision, this.edit(input, cues), bounds);
      if (!ok) {
        switch (runtime.failure) {
          case -11:
          case -5:
            return { failure: 'capacity' };
          case -6:
            return { failure: 'stale' };
          case -8:
          case -10:
            return { failure: 'unavailable' };
          case -9:
            return { failure: 'obstructed' };
          default:
            return { failure: 'invalid' };
        }
      }
    } catch (error) {
      if (error instanceof DeltaError && error.code !== 'oversized') return { failure: error.code };
      return { failure: 'invalid' };
    }
    const revision = Object.freeze({ ...r, revision: runtime.revision });
    this.reindex();
    this.spatial.advance(revision);
    this.publishing = true;
    try {
      for (const listener of [...this.listeners]) {
        try {
          listener(revision, cues);
        } catch (error) {
          globalThis.reportError?.(error);
        }
      }
    } finally {
      this.publishing = false;
    }
    return { revision };
  }
}
export { VoxelOperations };
