import { SOUND_BATCH_LIMITS } from '@ashfox/engine-core/exports/nonWorld';
import type { SoundProduct } from '@ashfox/audio-core';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type DiskCacheContext } from '../bundle/contract';
import {
  resolveSoundDeliveryEntry,
  writeCachedBuildEntry,
  type ResolvedBuildEntry,
} from './bundleCache';
import type { NodeBuildOptions } from './diskCache';
import type { PlannedEntry } from './entryPlan';
import { entrySelectorKey } from './planLayout';
import type { WorkerPoolHandle } from './workerPool';
import { runBuildSoundTask, type BuildSoundTaskInput, type TargetExportSpec } from './workerCore';

const hasSharedTarget = (recipe: Readonly<Record<string, unknown>>): boolean => {
  const output = recipe.output;
  return (
    typeof output === 'object' &&
    output !== null &&
    (output as Readonly<Record<string, unknown>>).targetLufs !== undefined
  );
};

const collectSoundTasks = (
  entries: readonly PlannedEntry[],
  targetsByEntry?: ReadonlyMap<string, readonly TargetExportSpec[]>,
) => {
  const jobs: {
    readonly entryKey: string;
    readonly weight: number;
    readonly task: BuildSoundTaskInput;
  }[] = [];
  for (const entry of entries) {
    const { resolvedRecipe, budget } = entry.sound!.prepare();
    const variants = budget.variantWork;
    const entryKey = entrySelectorKey(entry.entry);
    const auditTarget = targetsByEntry?.get(entryKey)?.[0]?.name ?? null;
    // Delivery audits and shared mastering both require the complete variant set.
    // Check-only fixed-gain entries retain their independent variant jobs.
    if (auditTarget !== null || hasSharedTarget(resolvedRecipe) || variants.length <= 1) {
      jobs.push({
        entryKey,
        weight: budget.weightedFrames,
        task: {
          kind: 'build-sound',
          entryPath: entry.sourcePath,
          resolvedRecipe,
          auditTarget,
        },
      });
      continue;
    }
    for (const v of variants) {
      jobs.push({
        entryKey,
        weight: v.weightedFrames,
        task: {
          kind: 'build-sound',
          auditTarget: null,
          entryPath: entry.sourcePath,
          resolvedRecipe,
          variantId: v.id,
        },
      });
    }
  }
  return jobs.sort((a, b) => b.weight - a.weight);
};

// Bound both the number of prepared recipes and aggregate PCM even with
// a large worker pool. A larger single recipe always runs by itself.
export function* soundBatches(entries: readonly PlannedEntry[]) {
  let batch: PlannedEntry[] = [];
  let frames = 0;
  for (const entry of entries) {
    const next = entry.sound!.budget.outputFrames;
    if (
      batch.length &&
      (batch.length === SOUND_BATCH_LIMITS.recipes ||
        frames + next > SOUND_BATCH_LIMITS.outputFrames)
    ) {
      yield batch;
      batch = [];
      frames = 0;
    }
    batch.push(entry);
    frames += next;
  }
  if (batch.length) yield batch;
}

export const compileUncachedSounds = async (
  uncached: readonly PlannedEntry[],
  pool: WorkerPoolHandle,
  signal?: AbortSignal,
  targetsByEntry?: ReadonlyMap<string, readonly TargetExportSpec[]>,
): Promise<ReadonlyMap<string, readonly SoundProduct[]>> => {
  const jobs = collectSoundTasks(uncached, targetsByEntry);
  const replies = await pool.run(
    jobs.map((j) => j.task),
    runBuildSoundTask,
    signal,
  );
  const byEntry = new Map<string, SoundProduct[]>();
  jobs.forEach((job, idx) => {
    const reply = replies[idx];
    if (reply?.kind !== 'build-sound') {
      throw new BuildFailure('build.worker', 'Invalid sound reply', 3);
    }
    const auditTarget = job.task.auditTarget;
    if (
      auditTarget === null
        ? reply.audit !== null
        : reply.audit?.targetName !== auditTarget || reply.audit.passed !== true
    ) {
      throw new BuildFailure('build.worker', 'Invalid sound audit evidence', 3);
    }
    const list = byEntry.get(job.entryKey) ?? [];
    list.push(...reply.sounds);
    byEntry.set(job.entryKey, list);
  });
  for (const list of byEntry.values()) list.sort((a, b) => compareText(a.variant, b.variant));
  return byEntry;
};

export const resolveUncachedSoundBuilds = async (
  uncachedSounds: readonly PlannedEntry[],
  targetsByEntry: ReadonlyMap<string, readonly TargetExportSpec[]>,
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
  pool: WorkerPoolHandle,
  signal?: AbortSignal,
  stageAudio?: NodeBuildOptions['stageAudio'],
): Promise<void> => {
  for (const batch of soundBatches(uncachedSounds)) {
    const compiledMap = await compileUncachedSounds(batch, pool, signal, targetsByEntry);
    for (const entry of batch) {
      const key = entrySelectorKey(entry.entry);
      const sounds = compiledMap.get(key)!;
      const targets = targetsByEntry.get(key) ?? [];
      const item: ResolvedBuildEntry =
        targets.length === 0
          ? { entry, state: 'checked', productKind: 'sound' }
          : resolveSoundDeliveryEntry(entry, targets, sounds, cache, stageAudio);
      resolved.set(key, item);
      if (item.state === 'checked') writeCachedBuildEntry(item, targets, cache);
    }
  }
};
