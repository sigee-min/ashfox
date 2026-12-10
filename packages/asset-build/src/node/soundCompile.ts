import type { SoundProduct } from '@ashfox/audio-core';
import { compareText, encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure } from '../bundle/contract';
import { buildSoundMetadata } from '../bundle/delivery/sound';
import { writeCachedBuildEntry, type ResolvedBuildEntry } from './bundleCache';
import type { DiskCacheContext } from './diskCache';
import type { PlannedEntry } from './entryPlan';
import { entrySelectorKey } from './planLayout';
import { resolveSoundEntryHooksJson } from './soundPlan';
import type { WorkerPoolHandle } from './workerPool';
import { executeWorkerTask, type TargetExportSpec, type WorkerTaskInput } from './workerTask';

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
    readonly task: Extract<WorkerTaskInput, { readonly kind: 'build-sound' }>;
  }[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'sound' || !entry.preparedSound) continue;
    const { resolvedRecipe, budget } = entry.preparedSound;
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

export const compileUncachedSounds = async (
  uncached: readonly PlannedEntry[],
  pool: WorkerPoolHandle,
  signal?: AbortSignal,
  targetsByEntry?: ReadonlyMap<string, readonly TargetExportSpec[]>,
): Promise<ReadonlyMap<string, readonly SoundProduct[]>> => {
  const jobs = collectSoundTasks(uncached, targetsByEntry);
  if (jobs.length === 0) return new Map();
  const replies = await pool.run(
    jobs.map((j) => j.task),
    executeWorkerTask,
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
): Promise<void> => {
  if (uncachedSounds.length === 0) return;
  const compiledMap = await compileUncachedSounds(uncachedSounds, pool, signal, targetsByEntry);
  for (const entry of uncachedSounds) {
    const key = entrySelectorKey(entry.entry);
    const sounds = compiledMap.get(key)!;
    const targets = targetsByEntry.get(key) ?? [];
    const hooksJson = resolveSoundEntryHooksJson(entry.sourcePath, entry.files);
    const item: ResolvedBuildEntry =
      targets.length === 0
        ? { entry, state: 'checked', productKind: 'sound' }
        : {
            entry,
            state: 'built',
            productKind: 'sound',
            metadata: buildSoundMetadata(sounds),
            sounds,
            ...(hooksJson ? { hooksJson } : {}),
            targets: targets.map((t) => ({
              targetName: t.name,
              files: [
                ...sounds.map((s) => ({ path: `${t.name}/${s.variant}.wav`, bytes: s.wav })),
                ...(hooksJson
                  ? [{ path: `${t.name}.hooks.json`, bytes: encodeUtf8(hooksJson) }]
                  : []),
              ],
            })),
          };
    resolved.set(key, item);
    writeCachedBuildEntry(item, targets, cache);
  }
};
