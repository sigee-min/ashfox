import {
  installSimulationModule,
  requireSimulationModule,
  type SimulationInput,
} from '../../../spec/simulation';
import type {
  BlockCue,
  RevisionListener,
  BlockEdit,
  VoxelOccupant,
  VoxelResult,
} from '../../../spec/gameplay/edits';
import { REGIONAL_WATER_BODY_CAPACITY, type RegionalRevision } from '../../../spec/regionalIndex';
import { DeltaError, deltaRequire } from '../gameplay/delta/codec';
import { readVoxelCut, voxelProjection } from '../gameplay/delta';
import { RegionalSpatial } from '../spatial/regional';
import { VoxelContacts } from './contacts';
import { VoxelMemory, type VoxelPoint } from './runtime';
import { absoluteVoxelCell, openVoxelData, voxelResidents } from './resident';
import {
  type RegionalSource,
  openRegionalSource,
  regionalPack,
  installedBlocks,
  regionalBlocksFromPack,
} from '../regionalSource';

type LinkedVoxels = Awaited<ReturnType<typeof openVoxelData>>;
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
interface CellMotion {
  name: string;
  start: readonly number[];
  end: readonly number[];
  values: number[];
  duration: number;
  elapsed: number;
}
export class VoxelOperations {
  private readonly motions = new Map<string, CellMotion>();
  sample(x: number, y: number, z: number) {
    if (this.motions.size)
      return this.motions.get([x, y, z].map((n) => Math.floor(n / this.meters + 1e-7)).join(','))
        ?.values;
  }
  advance(dt: number, update: (name: string) => void) {
    if (!this.motions.size) return;
    const active = new Set<string>();
    for (const [key, m] of this.motions) {
      active.add(m.name);
      m.elapsed += dt;
      if (m.elapsed >= m.duration) {
        this.motions.delete(key);
        continue;
      }
      const t = m.elapsed / m.duration;
      for (let i = 0; i < m.values.length; i++) m.values[i] = m.start[i]! * (1 - t) + m.end[i]! * t;
    }
    for (const name of active) update(name);
  }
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
  reindex(streaming = true) {
    if (streaming) this.motions.clear();
    this.contacts.refresh(this.owners, streaming);
    this.spatial.reindex(this.contacts);
  }
  subscribe(listener: RevisionListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  address(point: VoxelPoint) {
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
  pick(origin: VoxelPoint, displacement: VoxelPoint): BlockEdit | null | undefined {
    const { runtime, bricks, blocks } = this.linked;
    const scale = ([x, y, z]: VoxelPoint): VoxelPoint => [
      x / this.meters,
      y / this.meters,
      z / this.meters,
    ];
    const hit = runtime.trace(scale(origin), undefined, scale(displacement), 0xffffffff);
    if (hit === undefined) return;
    if (!hit) return null;
    const [tile, x, y, z] = runtime.output;
    const block = blocks[hit - 1]!;
    const bits = 'block' in block ? block.bits : 0;
    return {
      cell: absoluteVoxelCell(bricks[tile!]!, [x!, y!, z!]),
      blockId: this.blockId(block.name)!,
      facing: bits & 3,
      state: bits >> 2,
    };
  }
  blockPart(point: VoxelPoint, joint: string) {
    try {
      const { tile, placement, cell } = this.address(point);
      const [x, y, z] = cell;
      const { runtime, blocks } = this.linked;
      const id = runtime.sample({ tile, x, y, z });
      const block = id && blocks[id - 1];
      if (!block || !('block' in block)) return;
      const part = block.states?.parts.find((p) => p.joint === joint);
      if (part) return { placement, cell, state: runtime.output[3]!, part: { ...part } };
    } catch (e) {
      if (!(e instanceof DeltaError) || e.code !== 'unavailable') throw e;
    }
  }
  blockId(name: string) {
    return this.linked.runtime.definitions.get(name);
  }
  private edit(
    changes: readonly BlockEdit[],
    cues: BlockCue[],
    motion: Map<string, CellMotion | undefined>,
  ) {
    const { runtime } = this.linked;
    deltaRequire(changes.length > 0);
    return changes.map(({ cell, blockId, facing, state }) => {
      const {
        tile,
        cell: [x, y, z],
      } = this.address(cell);
      const at = { tile, x, y, z };
      const startCue = cues.length;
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
      const key = cell.join(',');
      const after = runtime.abi.resolve(blockId, facing, state);
      deltaRequire(after >= 0);
      if (before && !after) deltaRequire(this.spatial.dryEdit(cell), 'unavailable');
      if (this.motions.has(key) && before !== after) motion.set(key, undefined);
      if (old && 'block' in old && this.blockId(old.name) === blockId) {
        const from = runtime.output[3]!;
        const edge = old.states?.transitions.find((e) => e.from === from && e.to === state);
        if (edge && edge.duration > 0 && old.states?.parts.length) {
          const pose = (code: number) => old.states!.poses.find((p) => p.code === code)!.values;
          const start = this.motions.get(key)?.values ?? pose(from);
          motion.set(key, {
            name: old.name,
            start,
            end: pose(state),
            values: [...start],
            duration: edge.duration,
            elapsed: 0,
          });
        }
        for (const cue of edge?.cues ?? []) cues.push({ cell: [...cell], ...cue });
      }
      return { ...at, before, after, cues: cues.length - startCue };
    });
  }
  private cut(bytes: Uint8Array) {
    const { world, baseDigest, revision, cells } = readVoxelCut(bytes);
    deltaRequire(
      world === this.spatial.revision.world && baseDigest === this.spatial.revision.baseDigest,
      'stale',
    );
    const rows = cells.map(({ cell, ...value }) => {
      const address = this.address(cell);
      if (!value.blockId) deltaRequire(this.spatial.dryEdit(cell), 'unavailable');
      return { ...address, ...value };
    });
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
    const motion = new Map<string, CellMotion | undefined>();
    const scale = ([x, y, z]: VoxelPoint): VoxelPoint => [
      x / this.meters,
      y / this.meters,
      z / this.meters,
    ];
    try {
      const bounds = occupants.map(({ min, max }) => ({
        min: scale(min),
        max: scale(max),
      }));
      const ok =
        input instanceof Uint8Array
          ? runtime.restore(r.revision, this.cut(input), bounds)
          : runtime.edit(r.revision, this.edit(input, cues, motion), bounds);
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
    if (input instanceof Uint8Array) this.motions.clear();
    for (const [key, m] of motion)
      if (m) this.motions.set(key, m);
      else this.motions.delete(key);
    this.reindex(false);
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

export function bindVoxelOperations(
  linked: LinkedVoxels,
  spatial: RegionalSpatial,
  source: RegionalSource,
  { names, order, removed }: Awaited<ReturnType<typeof voxelResidents>>,
) {
  const { blockMeters: meters, tileBlocks } = source.index.header;
  const contacts = new VoxelContacts(
    linked,
    names,
    order,
    source.index.header,
    tileBlocks,
    source.index.header.floorTick / 2,
    removed,
  );
  const operations = new VoxelOperations(linked, spatial, meters, contacts);
  operations.reindex();

  return { contacts, operations };
}

/**
 * Open current.json through the supplied reader. No default network or file access.
 * Use pinSet().keep_loaded([[x,z]]) for simulation and collision. Operations take the
 * current spatial.revision, and save() returns caller-owned AFXD v2 bytes.
 * Dispose releases the runtime, spatial pins and all decoded source data.
 */
export async function openVoxelWorld(
  url: string,
  world: string,
  input: SimulationInput,
  options: Parameters<typeof openRegionalSource>[1],
) {
  installSimulationModule(input);
  const module = requireSimulationModule();
  const source = await openRegionalSource(url, options);
  const signal = options.signal ?? new AbortController().signal;
  const spatial = new RegionalSpatial(source, world, REGIONAL_WATER_BODY_CAPACITY);
  let runtime: LinkedVoxels['runtime'] | undefined;
  const dispose = () => {
    spatial.dispose();
    runtime?.dispose();
    source.residency.dispose();
  };
  try {
    const pack = await regionalPack(source, url, signal);
    const blocks = installedBlocks(
      source.index.header.archetypes,
      await regionalBlocksFromPack(pack, options.fetchFn, signal),
    );
    const data = await voxelResidents(source, signal);
    const { residents, decks } = data;
    const { generation, baseDigest: digest } = spatial.revision;
    const memory = new VoxelMemory();
    const open = (pins: ReadonlySet<string>, scope: AbortSignal) =>
      openVoxelData(
        module,
        { world, digest, generation, blocks, decks, memory, ...VOXEL_BUDGET },
        residents,
        { keys: new Set(), pins },
        scope,
        runtime,
      );
    const linked = await open(new Set(), signal);
    runtime = linked.runtime;
    const { operations } = bindVoxelOperations(linked, spatial, source, data);
    spatial.bindRegions(
      module,
      async (pins, scope) => {
        const next = await open(pins, AbortSignal.any([scope, signal]));
        return (accepted) => {
          if (!accepted) return next.runtime.dispose();
          runtime?.dispose();
          Object.assign(linked, next);
          runtime = next.runtime;
          operations.reindex();
        };
      },
      options.concurrency,
    );
    return {
      get runtime() {
        return linked.runtime;
      },
      pinSet: () => spatial.pinSet(),
      spatial,
      operations,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
export const VOXEL_BUDGET = Object.freeze({
  pages: 32,
  edits: 4096,
  steps: 65536,
});
