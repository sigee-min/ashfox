import { installSimulationModule, requireSimulationModule } from '../../spec/simulation';
import { voxelInput, voxelResult } from '../../spec/voxelRecords';
import { VoxelRuntime, type QueryCover, type CoverBase, type QueryCut } from './voxel/runtime';
import type { SimulationBatch, SimulationPort, QueryCommand, RigBlock } from './batch';
import { readPoseRig } from './pose';
import { openSpatialReader, type SpatialBlock } from './spatial/world';

type WorkerBlock = RigBlock | QueryCover | SpatialBlock;
function openQueries(blocks: WorkerBlock[], cover: ReturnType<typeof openQueryCover>) {
  const first = blocks[0];
  if (!first) throw new Error('Empty simulation revision');
  if (first.kind === 'rig') {
    const rig = readPoseRig(first.bytes, first.zones);
    return (batch: SimulationBatch) => {
      if (!('clips' in batch) || (batch.kind === 'hitzones' && !batch.instances))
        throw new Error('Expected rig samples');
      return rig.samples(
        batch.clips,
        batch.seconds,
        batch.kind === 'hitzones' ? batch.instances : undefined,
      );
    };
  }
  if (first.kind === 'spatial') {
    const split = blocks.findIndex((b) => b.kind === 'base');
    const data = split < 0 ? undefined : cover(blocks.slice(split) as QueryCover[]);
    return openSpatialReader(
      (split < 0 ? blocks : blocks.slice(0, split)) as SpatialBlock[],
      data?.runtime,
    );
  }
  return cover(blocks as QueryCover[]).run;
}

/** The installed revision of one port. A query must name the generation it was built for. */
function createSimulationTable() {
  let blocks = new Map<number, WorkerBlock>();
  let generation = 0;
  let cover = openQueryCover();
  let run: ReturnType<typeof openQueries> | undefined;
  return {
    release(named: number) {
      if (named !== generation) return;
      cover = openQueryCover();
      run = undefined;
      blocks.clear();
    },
    install(command: Extract<QueryCommand<WorkerBlock>, { type: 'install' }>) {
      if (command.module) installSimulationModule(command.module);
      requireSimulationModule();
      const next = new Map(command.changed);
      for (const id of command.order) {
        if (next.has(id)) continue;
        const block = blocks.get(id);
        if (!block) throw new Error('Missing simulation block');
        next.set(id, block);
      }
      const ordered = command.order.map((id) => next.get(id)!);
      if (!ordered.some((block) => block.kind === 'base')) cover = openQueryCover();
      run = openQueries(ordered, cover);
      blocks = next;
      generation = command.generation;
    },
    query(named: number, batch: SimulationBatch) {
      if (!run || named !== generation) throw new Error('Stale simulation generation');
      return run(batch);
    },
  };
}

/** Attach to a dedicated MessagePort in either a module Worker or a Node worker thread. */
export function serveSimulation(port: SimulationPort) {
  const table = createSimulationTable();
  port.addEventListener('message', (event) => {
    const command = (event as { data: QueryCommand<WorkerBlock> }).data;
    const { generation } = command;
    try {
      if (command.type === 'run') {
        const output = table.query(generation, command.batch);
        port.postMessage({ generation, output }, [output.buffer as ArrayBuffer]);
        return;
      }
      if (command.type === 'release') table.release(generation);
      else table.install(command);
      port.postMessage({ generation }, []);
    } catch (error) {
      port.postMessage({ generation, error: String(error) }, []);
    }
  });
  port.start();
}

function installCover(base: CoverBase, records: QueryCover[]) {
  const runtime = new VoxelRuntime(requireSimulationModule(), base.generation, undefined, false);
  for (const record of records) {
    if (record.kind !== 'record') throw new Error('Invalid simulation block');
    const { op, data, args } = record;
    if (op === 'tile') {
      const [x, y, z, palette, demand, length, w, h, d] = args;
      runtime.tile(
        [x!, y!, z!],
        palette!,
        data,
        new DataView(data.buffer, data.byteOffset).getBigUint64(0, true),
        demand!,
        length!,
        [w!, h!, d!],
      );
    } else {
      const call = voxelInput(runtime.abi, data)[op] as (...a: number[]) => number;
      voxelResult(call(...args));
    }
  }
  runtime.open();
  return runtime;
}
function openQueryCover() {
  let current: CoverBase | undefined;
  let instance: VoxelRuntime | undefined;
  let previous: QueryCut | undefined;
  return (blocks: QueryCover[]) => {
    const [base, patch] = blocks;
    if (base?.kind !== 'base' || patch?.kind !== 'cut')
      throw new Error('Incomplete voxel revision');
    const runtime = current === base && instance ? instance : installCover(base, blocks.slice(2));
    if (
      (instance !== runtime || previous !== patch) &&
      (runtime.revision || patch.cut.cells.length) &&
      !runtime.restore(runtime.revision, patch.cut, [])
    )
      throw new Error('Cannot install voxel revision');
    if (instance === runtime && previous)
      for (const id of previous.detached) runtime.abi.attachment(id, true);
    for (const id of patch.detached) runtime.abi.attachment(id, false);
    previous = patch;
    current = base;
    instance = runtime;
    return { runtime, run: (batch: SimulationBatch) => queryVoxels(runtime, batch) };
  };
}

function queryVoxels(runtime: VoxelRuntime, batch: SimulationBatch) {
  if ('steps' in batch) return queryRoutes(runtime, batch);
  if (!('mask' in batch)) throw new Error('Expected voxel queries');
  const { min, max, displacement: v, mask } = batch;
  if (batch.kind === 'sweep' && !max) throw new RangeError('Missing sweep bounds');
  const upper = max ?? min;
  const out = new Float64Array(mask.length * 9);
  for (let i = 0; i < mask.length; i++) {
    const j = i * 3;
    const code = runtime.abi.trace(
      Number(batch.kind === 'ray'),
      min[j]!,
      min[j + 1]!,
      min[j + 2]!,
      upper[j]!,
      upper[j + 1]!,
      upper[j + 2]!,
      v[j]!,
      v[j + 1]!,
      v[j + 2]!,
      mask[i]!,
    );
    out[i * 9] = code;
    if (code > 0) {
      const hit = runtime.output;
      for (let k = 0; k < 8; k++) out[i * 9 + 1 + k] = hit[k]!;
    }
  }
  return out;
}

function queryRoutes(
  runtime: VoxelRuntime,
  { from: a, to: b, steps, openings }: Extract<SimulationBatch, { kind: 'route' }>,
) {
  if (!Number.isSafeInteger(steps) || steps < 1) throw new RangeError('Invalid route span');
  const stride = 1 + steps * 4;
  const out = new Float64Array(stride * openings.length);
  for (let i = 0; i < openings.length; i++) {
    const j = i * 4,
      start = i * stride;
    let cursor = runtime.abi.route(
      a[j]!,
      a[j + 1]!,
      a[j + 2]!,
      a[j + 3]!,
      b[j]!,
      b[j + 1]!,
      b[j + 2]!,
      b[j + 3]!,
      openings[i]!,
    );
    let count = 0;
    while (cursor > 0 && count < steps) {
      cursor = runtime.visit(cursor);
      const row = runtime.output;
      for (let k = 0; k < 4; k++) out[start + 1 + 4 * count + k] = row[k]!;
      count++;
    }
    out[start] = cursor > 0 ? -5 : cursor < 0 ? cursor : count;
    for (let l = 0, r = count - 1; l < r; l++, r--)
      for (let k = 0; k < 4; k++) {
        const u = start + 1 + l * 4 + k,
          v = start + 1 + r * 4 + k;
        const tmp = out[u]!;
        out[u] = out[v]!;
        out[v] = tmp;
      }
  }
  return out;
}
