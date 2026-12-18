import type { SoundProduct } from '@ashfox/audio-core';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure } from '../bundle/contract';
import {
  resolveSoundDeliveryEntry,
  writeCachedBuildEntry,
  type ResolvedBuildEntry,
} from './bundleCache';
import type { DiskCacheContext } from './diskCache';
import type { PlannedEntry } from './entryPlan';
import type { WorkerPoolHandle } from './workerPool';
import { runBuildSoundTask, type BuildSoundTaskInput } from './workerCore';

const hasSharedTarget = (recipe: Readonly<Record<string, unknown>>): boolean => {
  const output = recipe.output;
  return (
    typeof output === 'object' &&
    output !== null &&
    (output as Readonly<Record<string, unknown>>).targetLufs !== undefined
  );
};

const collectSoundTasks = (entries: readonly PlannedEntry[], forDelivery: boolean) => {
  const jobs: {
    readonly entryKey: string;
    readonly weight: number;
    readonly task: BuildSoundTaskInput;
  }[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'sound' || !entry.preparedSound) continue;
    const { resolvedRecipe, budget } = entry.preparedSound;
    const variants = budget.variantWork;
    const auditTarget = forDelivery ? (entry.targets[0]?.name ?? null) : null;
    // Delivery audits and shared mastering both require the complete variant set.
    // Check-only fixed-gain entries retain their independent variant jobs.
    if (auditTarget !== null || hasSharedTarget(resolvedRecipe) || variants.length <= 1) {
      jobs.push({
        entryKey: entry.key,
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
        entryKey: entry.key,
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

export const compileUncachedSounds = async (
  uncached: readonly PlannedEntry[],
  pool: WorkerPoolHandle,
  signal?: AbortSignal,
  forDelivery = false,
): Promise<ReadonlyMap<string, readonly SoundProduct[]>> => {
  const jobs = collectSoundTasks(uncached, forDelivery);
  if (jobs.length === 0) return new Map();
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
  cache: DiskCacheContext,
  resolved: Map<string, ResolvedBuildEntry>,
  pool: WorkerPoolHandle,
  signal?: AbortSignal,
): Promise<void> => {
  if (uncachedSounds.length === 0) return;
  const compiledMap = await compileUncachedSounds(uncachedSounds, pool, signal, true);
  for (const entry of uncachedSounds) {
    const sounds = compiledMap.get(entry.key)!;
    const item: ResolvedBuildEntry =
      entry.targets.length === 0
        ? { entry, state: 'checked', productKind: 'sound' }
        : resolveSoundDeliveryEntry(entry, sounds);
    resolved.set(entry.key, item);
    writeCachedBuildEntry(item, cache);
  }
};
