/**
 * Builds one world of a workspace into a published regional generation (#3721), for a build of the
 * world alone, for a world entry of a bundle and for an observation.
 *
 * Before publishing a generation, publishRegional verifies the staged index and files, applies
 * the world limits and checks the ground of each tile against the shared floor.
 *
 * Owner: asset-build/node.
 * Guarantees:
 * - The same input, compiler and settings give the same generation; a current one that this cache
 *   saw pass the gate and whose files still match their digests is kept without a layout and
 *   without decoding. A changed input encodes only changed tiles, archetypes and texture layers.
 * - A failure or a cancel leaves `current.json` as it was, with no worker or staging left behind.
 * - The caller holds the output lock of the root it publishes into.
 */
import { worldContent } from '../../../library/sdk/content/worldLife';
import { generationFiles, materialize, withWorldDirectory } from './regionalFiles';
import * as path from 'node:path';
import { isMainThread, workerData } from 'node:worker_threads';
import {
  waitForMeshoptEncoder,
  workspaceEntryDeclarations,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  evaluateStructureQuality,
  openRegionalWorld,
  runRegionalJob,
  type RegionalWrite,
  writeRegional,
  checkRegionalStructures,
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
import { verifyGeneration } from '../bundle/regional/verify';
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
import {
  regionalModel,
  regionalBlockModels,
  runEncodeStructureArchetypeTask,
} from './regionalArchetype';
import type { EncodeStructureArchetypeReply, EncodeStructureArchetypeTask } from './workerCore';
import { encodeTerrainLayer } from './terrainEncodeWorker';
import { createRegionalEncoder } from './regionalTextures';
import { type RegionalTileReply, type RegionalTileTask } from './regionalTileTask';
import { shareInput } from './sharedInput';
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
    run: async <I, O>(task: I, local: (task: I) => O | Promise<O>): Promise<O> => {
      assertNotAborted(signal);
      if (pool) return (await pool.run<I, O>([task], local))[0]!;
      return size > 1 ? runOnSibling<I, O>(task, local) : local(task);
    },
    close: async () => pool?.close(),
  };
};

const tilePool =
  (jobs: ReturnType<typeof regionalJobs>) =>
  (context: RegionalContext): RegionalPool => {
    const shared = shareInput(context);
    return {
      size: jobs.size,
      run: async (job) => {
        const task: RegionalTileTask = {
          kind: 'build-regional-tile',
          context: shared,
          job,
        };
        const reply = await jobs.run<RegionalTileTask, RegionalTileReply>(task, () => ({
          kind: task.kind,
          built: runRegionalJob(job, context),
        }));
        return reply.built;
      },
      close: async () => {},
    };
  };

interface Publication {
  /** Files the workspace delivers on their own: each passes the gate of its kind here too. */
  readonly delivered: ReadonlySet<string>;
  readonly cache: DiskCacheContext;
  readonly jobs: number;
  readonly signal?: AbortSignal;
  /** What this build has counted so far, where its structures were already read through it. */
  readonly work?: ReturnType<typeof regionalCache>;
  /** Spooled structure files by workspace path, when `stageStructures` prepared them. */
  readonly structures?: ReadonlyMap<string, string>;
  /** Runs once every file is made, before the generation is named. */
  readonly check?: (warnings: Warnings) => void;
}

const prepareWorld = async (
  world: RegionalWorld,
  { delivered, cache, signal, structures, work = regionalCache(cache, signal) }: Publication,
  jobs: ReturnType<typeof regionalJobs>,
  laidOut?: ReturnType<RegionalWorld['layOut']>,
) => {
  await waitForMeshoptEncoder();
  assertNotAborted(signal);
  const { input, plan, surfaces, scene, revision, objectOf, sourceOf, modelAt } =
    laidOut ?? world.layOut();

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
  const encodeStructure: RegionalWrite['encodeStructure'] =
    jobs.size > 1 && structures
      ? async ({ id, layers, editable, clustered, definitions }) => {
          const source = sourceOf(id);
          const file = source?.isStructure ? structures.get(source.file) : undefined;
          if (!file) return undefined;
          const task: EncodeStructureArchetypeTask = {
            kind: 'encode-structure-archetype',
            id,
            file,
            delivered: delivered.has(source!.file),
            layers,
            editable,
            clustered,
            definitions: [...definitions],
            cache,
          };
          const reply = await jobs.run<EncodeStructureArchetypeTask, EncodeStructureArchetypeReply>(
            task,
            (one) => runEncodeStructureArchetypeTask(one, signal),
          );
          work.stats.archetype.hits += reply.stats.hits;
          work.stats.archetype.misses += reply.stats.misses;
          work.stats.archetype.rebuiltBytes += reply.stats.rebuiltBytes;
          work.stats.archetype.elapsedMs += reply.stats.elapsedMs;
          return reply.encoded;
        }
      : undefined;
  const write: RegionalWrite = {
    input,
    plan,
    surfaces,
    scene,
    revision,
    concurrency: jobs.size,
    isStructure: (id) => sourceOf(id)?.isStructure ?? false,
    encodeStructure,
    archetypeOf: async (id, models) => {
      const { file, object, actions } = objectOf(id);
      return modelOf(models, file, object, actions);
    },
    ...regionalBlockModels(world, modelAt, (file, object, models) => modelOf(models, file, object)),
    placeable: world.placeable(),
    encode: createRegionalEncoder(work, jobs.size, (task) => jobs.run(task, encodeTerrainLayer)),
    poolOf: (context, inline) =>
      cachedTiles(work, context, plan, jobs.size > 1 ? tilePool(jobs)(context) : inline),
    signal,
  };
  return { write, work };
};

/** The warnings of a world's plan, after its placed structures passed what a build refuses. */
export const checkWorld = async (
  world: RegionalWorld,
  { cache, signal }: Pick<Publication, 'cache' | 'signal'>,
) => {
  const jobs = regionalJobs(1, signal);
  const publication = { delivered: new Set<string>(), cache, jobs: 1, signal };
  const { write } = await prepareWorld(world, publication, jobs);
  await checkRegionalStructures(write);
  return write.plan.warnings;
};

/** Lays a world out and publishes it under `root`. */
export const publishWorld = async (root: string, world: RegionalWorld, options: Publication) => {
  const { cache, signal, check } = options;
  await waitForMeshoptEncoder();
  assertNotAborted(signal);
  const layout = world.layOut();
  const hasStructures = layout.plan.zones.some((zone) => zone.structures.length > 0);
  const smallWorld =
    layout.plan.tiles.size <= 4 &&
    !hasStructures &&
    (!layout.plan.exterior || layout.plan.exterior.rootLevel <= 2);
  const jobs = regionalJobs(smallWorld ? 1 : options.jobs, signal);
  try {
    const { write, work } = await prepareWorld(world, options, jobs, layout);
    const { plan } = write;
    const outputs = writeRegional(write);
    let report: RegionalReport | undefined;
    const checked = async function* () {
      report = yield* outputs;
      check?.(plan.warnings);
    };
    const published = await publishRegional(root, checked(), {
      signal,
      jobs: jobs.size,
      checkGround: async (tasks) => {
        const replies = await Promise.allSettled(
          tasks.map((task) => jobs.run(task, runGroundTask)),
        );
        return replies.map((reply) => {
          if (reply.status === 'rejected') throw reply.reason;
          return reply.value;
        });
      },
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

    pruneDiskCache(cache);
  }
};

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
): Promise<{
  readonly files: readonly Artifact[];
  readonly warnings: Warnings;
}> => {
  return withWorldDirectory(async (root) => {
    const { warnings } = await publishWorld(root, world, {
      delivered: new Set(),
      cache: cache ?? createDiskCache(root, 'memory', { noCache: true }),
      jobs,
      signal,
    });
    return { files: materialize(generationFiles(root)), warnings };
  });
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
  settings: NodeBuildOptions['settings'],
  signal: AbortSignal | undefined,
  { solved }: ReturnType<typeof regionalCache>,
) => {
  const entryPath = path.relative(snapshot.root, snapshot.input).split(path.sep).join('/');
  return {
    entryPath,
    world: openRegionalWorld(
      { ...regionalSourceOf(snapshot, entryPath, settings), signal, solved },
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
  const cache = createDiskCache(snapshot.root, toolchain, options);
  const work = regionalCache(cache, signal);
  const { entryPath, world } = snapshotWorld(snapshot, options?.settings, signal, work);
  const { name } = world;
  const output = `${snapshot.config.build.directory}/worlds/${name}`;
  const root = contained(snapshot.root, output);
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
    work,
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
