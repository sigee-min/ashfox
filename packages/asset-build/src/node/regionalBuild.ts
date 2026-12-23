/**
 * Builds one world of a workspace into a published regional generation (#3721).
 *
 * Owner: asset-build/node.
 * Guarantees:
 * - The same input, compiler and settings give the same generation; a current one that still
 *   verifies is kept without a layout. A changed input encodes only the texture layers that differ.
 * - A failure or a cancel leaves `current.json` as it was, with no worker or staging left behind.
 * - The caller holds the output lock of the workspace.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { serialize } from 'node:v8';
import {
  waitForMeshoptEncoder,
  workspaceEntryDeclarations,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  evaluateStructureQuality,
  openRegionalWorld,
  writeRegional,
  type RegionalContext,
  type RegionalPool,
  type RegionalReport,
} from '@ashfox/engine-core/exports/regional';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { currentOf, publishRegional } from '../bundle/regional/publish';
import { verifyGeneration } from '../bundle/regional/verify';
import { digest, json } from '../shared/digest';
import { createDiskCache, readCacheJson, writeCacheJson, type NodeBuildOptions } from './diskCache';
import { contained } from './paths';
import { regionalModel } from './regionalArchetype';
import { createRegionalEncoder } from './regionalTextures';
import {
  runRegionalTileTask,
  type RegionalTileReply,
  type RegionalTileTask,
} from './regionalTileTask';
import { assertSnapshot } from './snapshot';
import { loadBundledStdLibrary } from './stdlib';
import {
  assertNotAborted,
  createWorkerPool,
  getPoolWorkerPath,
  resolveWorkerCount,
} from './workerPool';

export interface RegionalBuildResult {
  readonly name: string;
  readonly generation: string;
  readonly directory: string;
  /** Files written and linked by this run; both 0 when the current generation was kept. */
  readonly written: number;
  readonly linked: number;
  /**
   * What the texture arrays of a generation built by this run cost, and the surface that set the
   * tile size of the archetypes' array.
   */
  readonly arrays?: RegionalReport['arrays'];
}

const isKept = (value: unknown): value is { readonly generation: string } =>
  typeof (value as { generation?: unknown } | null)?.generation === 'string';

const tilePool =
  (size: number, signal?: AbortSignal) =>
  (context: RegionalContext): RegionalPool => {
    const bytes = serialize(context);
    const shared = new SharedArrayBuffer(bytes.length);
    new Uint8Array(shared).set(bytes);
    const key = randomUUID();
    const pool = createWorkerPool(getPoolWorkerPath(), size, signal, size);
    return {
      size,
      run: async (job) => {
        const task: RegionalTileTask = { kind: 'build-regional-tile', key, context: shared, job };
        const [reply] = await pool.run<RegionalTileTask, RegionalTileReply>(
          [task],
          runRegionalTileTask,
        );
        return reply!.built;
      },
      close: pool.close,
    };
  };

export const buildRegionalWorld = async (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: NodeBuildOptions,
): Promise<RegionalBuildResult> => {
  const entryPath = path.relative(snapshot.root, snapshot.input).split(path.sep).join('/');
  const world = openRegionalWorld({
    settings: options?.settings,
    configuration: snapshot.configuration,
    files: snapshot.files,
    virtualLibraries: loadBundledStdLibrary(),
    entryPath,
    evaluateStructureAudit: evaluateStructureQuality,
  });
  const { name } = world;
  const output = `${snapshot.config.build.directory}/worlds/${name}`;
  const root = contained(snapshot.root, output);
  const cache = createDiskCache(snapshot.root, toolchain, options);
  // Declared entries are delivered products, so they decide which gates run.
  const entries = workspaceEntryDeclarations(snapshot.config)
    .map((entry) => entry.path)
    .sort();
  const key = digest(
    json(['regional', cache.fingerprint, entryPath, world.inputDigest, ...entries]),
  );
  const kept = readCacheJson(cache, key, isKept);
  if (kept && currentOf(root) === kept.generation) {
    const directory = path.join(root, 'generations', kept.generation);
    const intact = await verifyGeneration(directory).then(
      () => true,
      () => false,
    );
    if (intact) return { name, generation: kept.generation, directory, written: 0, linked: 0 };
  }
  await waitForMeshoptEncoder();
  assertNotAborted(signal);
  const { input, plan, surfaces, scene, revision, objectOf } = world.layOut();
  const delivered = new Set(entries);
  const built = new Map<string, ReturnType<typeof regionalModel>>();
  const jobs = resolveWorkerCount(Number.MAX_SAFE_INTEGER);
  const encoder = createRegionalEncoder(cache, signal);
  const outputs = writeRegional({
    input,
    plan,
    surfaces,
    scene,
    revision,
    archetypeOf: async (id) => {
      const { file, object } = objectOf(id);
      let model = built.get(file);
      if (!model) built.set(file, (model = regionalModel(object, delivered.has(file))));
      return model;
    },
    encode: encoder.encode,
    poolOf: jobs > 1 ? tilePool(jobs, signal) : undefined,
    signal,
  });
  // As a bundle does, a generation is not named for sources that changed while it was built.
  let report: RegionalReport | undefined;
  const checked = async function* () {
    report = yield* outputs;
    assertSnapshot(snapshot);
  };
  try {
    const published = await publishRegional(root, checked(), signal);
    writeCacheJson(cache, key, { generation: published.generation });
    const { generation, directory, written, linked } = published;
    return { name, generation, directory, written, linked, arrays: report!.arrays };
  } catch (error) {
    assertNotAborted(signal);
    // The writer names the archetype; a refused gate keeps its own code.
    const cause = (error as Error).cause;
    throw cause instanceof BuildFailure ? cause : error;
  } finally {
    await encoder.close();
  }
};
