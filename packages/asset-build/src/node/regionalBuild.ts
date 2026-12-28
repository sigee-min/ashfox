/**
 * Builds one world of a workspace into a published regional generation (#3721), for a build of the
 * world alone, for a world entry of a bundle and for an observation.
 *
 * The world audit that gated the old world delivery does not run on this path: its successor is
 * part of the regional verification and is not built yet (#3720).
 *
 * Owner: asset-build/node.
 * Guarantees:
 * - The same input, compiler and settings give the same generation; a current one that this cache
 *   saw pass the gate and whose files still match their digests is kept without a layout and
 *   without decoding. A changed input encodes only changed tiles, archetypes and texture layers.
 * - A failure or a cancel leaves `current.json` as it was, with no worker or staging left behind.
 * - The caller holds the output lock of the root it publishes into.
 */
import { loadVoxelModule } from '../bundle/sdk';
import { worldContent } from '../../../library/sdk/content/worldLife';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { serialize } from 'node:v8';
import { isMainThread, workerData } from 'node:worker_threads';
import {
  waitForMeshoptEncoder,
  workspaceEntryDeclarations,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  evaluateStructureQuality,
  openRegionalWorld,
  type RegionalWrite,
  writeRegional,
  type RegionalContext,
  type RegionalPool,
  type RegionalReport,
  type RegionalWorld,
  type RegionalWorldSource,
} from '@ashfox/engine-core/exports/regional';
import {
  BuildFailure,
  type Artifact,
  type Snapshot,
  type DiskCacheContext,
} from '../bundle/contract';
import { currentOf, publishRegional } from '../bundle/regional/publish';
import { runGroundTask } from '../bundle/regional/gate';
import type { CheckGround } from '../bundle/regional/gate';
import { verifyGeneration } from '../bundle/regional/verify';
import { compareText } from '@ashfox/internal-contracts';
import { digest, json } from '../shared/digest';
import {
  createDiskCache,
  pruneDiskCache,
  readCacheJson,
  writeCacheJson,
  type NodeBuildOptions,
} from './diskCache';
import { cachedTiles, regionalCache, regionalCounters } from './regionalCache';
import { contained } from './paths';
import { regionalModel, regionalBlocks, type RegionalBlockSource } from './regionalArchetype';
import { createRegionalEncoder } from './regionalTextures';
import {
  runRegionalTileTask,
  type RegionalTileReply,
  type RegionalTileTask,
} from './regionalTileTask';
import { assertSnapshot } from './snapshot';
import { loadLibraryCatalog } from './stdlib';
import {
  assertNotAborted,
  createWorkerPool,
  getPoolWorkerPath,
  resolveWorkerCount,
  runOnSibling,
} from './workerPool';

export interface RegionalBuildResult {
  readonly name: string;
  readonly generation: string;
  readonly directory: string;
  /** Encoded bytes and cumulative elapsed time per unit of work, excluding publication. */
  readonly reuse: ReturnType<typeof regionalCounters>;
  /** Files written and linked by this run; both 0 when the current generation was kept. */
  readonly written: number;
  readonly linked: number;
  /**
   * What the texture arrays of a generation built by this run cost, and the surface that set the
   * tile size of the archetypes' array.
   */
  readonly arrays?: RegionalReport['arrays'];
  readonly warnings: Warnings;
}

/** What the plan of a world tells its author. */
type Warnings = ReturnType<RegionalWorld['layOut']>['plan']['warnings'];

interface Kept {
  readonly pointer: string;
  readonly generation: string;
  readonly warnings: Warnings;
}

const isKept = (value: unknown): value is Kept => {
  const kept = value as Partial<Kept> | null;
  return typeof kept?.generation === 'string' && Array.isArray(kept.warnings);
};

const regionalJobs = (requested: number, signal?: AbortSignal) => {
  const size = resolveWorkerCount(requested);
  const nested = !isMainThread && workerData?.ashfoxPoolWorker;
  const pool =
    !nested && size > 1 ? createWorkerPool(getPoolWorkerPath(), size, signal, size) : undefined;
  return {
    size,
    run: async <I, O>(task: I, local: (task: I) => O): Promise<O> => {
      assertNotAborted(signal);
      if (pool) return (await pool.run<I, O>([task], local))[0]!;
      return size > 1 ? runOnSibling(task, local) : local(task);
    },
    close: async () => pool?.close(),
  };
};

const tilePool =
  (jobs: ReturnType<typeof regionalJobs>) =>
  (context: RegionalContext): RegionalPool => {
    const bytes = serialize(context);
    const shared = new SharedArrayBuffer(bytes.length);
    new Uint8Array(shared).set(bytes);
    const key = randomUUID();
    return {
      size: jobs.size,
      run: async (job) => {
        const task: RegionalTileTask = { kind: 'build-regional-tile', key, context: shared, job };
        const reply = await jobs.run<RegionalTileTask, RegionalTileReply>(
          task,
          runRegionalTileTask,
        );
        return reply.built;
      },
      close: async () => {},
    };
  };

// Bound the number of requests and surface the first failure in tile order.
const groundPool =
  (jobs: ReturnType<typeof regionalJobs>): CheckGround =>
  async (tasks) => {
    const results = [];
    for (let start = 0; start < tasks.length; start += jobs.size) {
      const chunk = tasks.slice(start, start + jobs.size);
      const replies = await Promise.allSettled(chunk.map((task) => jobs.run(task, runGroundTask)));
      for (const reply of replies) {
        if (reply.status === 'rejected') throw reply.reason;
        results.push(reply.value);
      }
    }
    return results;
  };

interface Publication {
  /** Files the workspace delivers on their own: each passes the gate of its kind here too. */
  readonly delivered: ReadonlySet<string>;
  readonly cache: DiskCacheContext;
  readonly jobs: number;
  readonly signal?: AbortSignal;
  /** Runs once every file is made, before the generation is named. */
  readonly check?: (warnings: Warnings) => void;
}

const prepareWorld = async (
  world: RegionalWorld,
  { delivered, cache, signal }: Publication,
  jobs: ReturnType<typeof regionalJobs>,
) => {
  await waitForMeshoptEncoder();
  assertNotAborted(signal);
  const { input, plan, surfaces, scene, revision, objectOf, modelAt } = world.layOut();
  const work = regionalCache(cache, signal);
  const encoder = createRegionalEncoder(work, signal);
  const modelOf = (
    built: Map<string, ReturnType<typeof regionalModel>>,
    file: string,
    object: ReturnType<typeof modelAt>,
    actions?: Readonly<Record<string, string>>,
  ) => {
    const key =
      actions && object.kind === 'model'
        ? JSON.stringify([
            file,
            object.product.telemetry?.rigContract,
            [...new Set(Object.values(actions))].sort(),
            Object.entries(actions).sort(),
          ])
        : file;
    let model = built.get(key);
    if (!model) built.set(key, (model = regionalModel(work, object, delivered.has(file), actions)));
    return model;
  };
  const blocks = new Map<string, RegionalBlockSource>();
  const write: RegionalWrite = {
    voxelModule: loadVoxelModule(),
    input,
    plan,
    surfaces,
    scene,
    revision,
    archetypeOf: async (id, models) => {
      const { file, object, actions } = objectOf(id);
      return modelOf(models, file, object, actions);
    },
    propOf: async (file, models) => {
      const object = modelAt(file);
      const model = await modelOf(models, file, object);
      if (object.kind !== 'model' || !('files' in model)) throw new Error('Expected model ' + file);
      const product = object.product;
      const id = product.entry.entryName;
      if (blocks.has(id) && blocks.get(id)!.product !== product)
        throw new Error('Ambiguous block ' + id);
      blocks.set(id, { product, bytes: model.files.find((f) => f.role === 'exterior.glb')!.bytes });
      return { ...model, block: { id, state: product.model.states?.initial ?? 0 } };
    },
    placeable: world.placeable(),
    blockFiles: () => regionalBlocks(world, blocks),
    encode: encoder.encode,
    poolOf: (context, inline) =>
      cachedTiles(work, context, jobs.size > 1 ? tilePool(jobs)(context) : inline),
    signal,
  };
  return { write, encoder, work };
};

/** Lays a world out and publishes it under `root`. */
const publishWorld = async (root: string, world: RegionalWorld, options: Publication) => {
  const { cache, signal, check } = options;
  const jobs = regionalJobs(options.jobs, signal);
  const { write, encoder, work } = await prepareWorld(world, options, jobs);
  const { plan } = write;
  const outputs = writeRegional(write);
  let report: RegionalReport | undefined;
  const checked = async function* () {
    report = yield* outputs;
    check?.(plan.warnings);
  };
  try {
    const checkGround = groundPool(jobs);
    const published = await publishRegional(root, checked(), {
      signal,
      checkGround,
    });
    return {
      ...published,
      reuse: work.stats,
      arrays: report!.arrays,
      warnings: plan.warnings,
    };
  } catch (error) {
    assertNotAborted(signal);
    // The writer names the archetype; a refused gate keeps its own code.
    const cause = (error as Error).cause;
    throw cause instanceof BuildFailure ? cause : error;
  } finally {
    await jobs.close();
    await encoder.close();
    pruneDiskCache(cache);
  }
};

const filesUnder = (root: string, directory = ''): readonly Artifact[] =>
  fs
    .readdirSync(path.join(root, directory), { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name))
    .flatMap((entry) => {
      const name = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return filesUnder(root, name);
      // A small file is read into a shared pool; a copy owns its bytes and can be handed over.
      return [{ path: name, bytes: new Uint8Array(fs.readFileSync(path.join(root, name))) }];
    });

/**
 * Publishes a world into memory: the files a build of it would write under its directory. Placed
 * files are not gated here, since each delivered one is checked as an entry of its own. Without a
 * cache nothing is kept on disk.
 */
export const worldGenerationFiles = async (
  world: RegionalWorld,
  {
    cache,
    jobs = resolveWorkerCount(Number.MAX_SAFE_INTEGER),
    signal,
  }: {
    readonly cache?: DiskCacheContext;
    readonly jobs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly files: readonly Artifact[]; readonly warnings: Warnings }> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-'));
  try {
    const { warnings } = await publishWorld(root, world, {
      delivered: new Set(),
      cache: cache ?? createDiskCache(root, 'memory', { noCache: true }),
      jobs,
      signal,
    });
    return { files: filesUnder(root), warnings };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

/** The world at `entryPath` of a snapshot, as the planner, its views and its build read it. */
export const regionalSourceOf = (
  snapshot: Snapshot,
  entryPath: string,
  settings?: NodeBuildOptions['settings'],
): RegionalWorldSource => ({
  settings,
  configuration: snapshot.configuration,
  files: snapshot.files,
  virtualLibraries: loadLibraryCatalog(snapshot.config),
  entryPath,
  evaluateStructureAudit: evaluateStructureQuality,
});

const snapshotWorld = (
  snapshot: Snapshot,
  settings?: NodeBuildOptions['settings'],
  signal?: AbortSignal,
) => {
  const entryPath = path.relative(snapshot.root, snapshot.input).split(path.sep).join('/');
  return {
    entryPath,
    world: openRegionalWorld(
      { ...regionalSourceOf(snapshot, entryPath, settings), signal },
      worldContent(),
    ),
  };
};

export const buildRegionalWorld = async (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: NodeBuildOptions,
  /** Refuses the build for what its plan warns of, before the generation is named. */
  accept?: (warnings: Warnings) => void,
): Promise<RegionalBuildResult> => {
  const { entryPath, world } = snapshotWorld(snapshot, options?.settings, signal);
  const { name } = world;
  const output = `${snapshot.config.build.directory}/worlds/${name}`;
  const root = contained(snapshot.root, output);
  const cache = createDiskCache(snapshot.root, toolchain, options);
  // Declared entries are delivered products, so they decide which gates run.
  const entries = workspaceEntryDeclarations(snapshot.config)
    .map((entry) => entry.path)
    .sort();
  const key = digest(
    json(['regional-aray-2', cache.fingerprint, entryPath, world.inputDigest, ...entries]),
  );
  const kept = readCacheJson(cache, key, isKept);
  const current = currentOf(root);
  if (
    kept &&
    current?.generation === kept.generation &&
    kept.pointer === digest(JSON.stringify(current))
  ) {
    const directory = path.join(root, 'generations', kept.generation);
    // This cache names a generation only after the whole gate passed on it, under a key that holds
    // the code. What is left to prove is that the files still are those bytes.
    const intact = await verifyGeneration(directory, current, null, signal).then(
      () => true,
      () => false,
    );
    assertNotAborted(signal);
    if (intact) {
      const { generation, warnings } = kept;
      accept?.(warnings);
      return {
        name,
        generation,
        directory,
        written: 0,
        linked: 0,
        reuse: regionalCounters(),
        warnings,
      };
    }
  }
  const published = await publishWorld(root, world, {
    delivered: new Set(entries),
    cache,
    jobs: resolveWorkerCount(Number.MAX_SAFE_INTEGER),
    signal,
    // As a bundle does, a generation is not named for sources that changed while it was built.
    check: (warnings) => {
      assertSnapshot(snapshot);
      accept?.(warnings);
    },
  });
  const { generation, directory, written, linked, arrays, warnings } = published;
  writeCacheJson(cache, key, {
    generation,
    warnings,
    pointer: digest(JSON.stringify(currentOf(root))),
  });
  return {
    name,
    generation,
    directory,
    written,
    linked,
    reuse: published.reuse,
    arrays,
    warnings,
  };
};
