import { inspect } from './inspect';
import { runJob, BuildFailure, type Snapshot } from '@ashfox/asset-build';
import { vfxExportWarnings, type AshfoxSettingsOverride } from '@ashfox/engine-core';
import { assertObservationActive } from './cancellation';
import type {
  ObservationAction,
  ObservationCheckResult,
  ObservationJob,
  Prepared,
  PrepareOptions,
  SourceInput,
} from './contract';
import { prepareObservation, readObservationFileSnapshot, sealObservation } from './prepare';

const runObservationJob = async <T>(
  file: string,
  sealed: Snapshot,
  signal: AbortSignal,
  action: ObservationAction,
  sourceFile?: string,
): Promise<T> => {
  assertObservationActive(signal);
  const observe: ObservationJob = { snapshot: sealed, action };
  const result = await runJob<T>(file, { observe }, signal).finally(() => {
    assertObservationActive(signal);
  });
  if (sourceFile && readObservationFileSnapshot(sourceFile).hash !== sealed.hash)
    throw new BuildFailure('observe.stale', 'Source changed during compilation', 2);
  return result;
};

export const prepareWorker = (
  file: string,
  sealed: Snapshot,
  signal: AbortSignal,
  options?: PrepareOptions,
  sourceFile?: string,
): Promise<Prepared> =>
  runObservationJob(file, sealed, signal, { kind: 'prepare', options }, sourceFile);

export const checkWorker = (
  file: string,
  input: SourceInput,
  signal: AbortSignal,
  settings: AshfoxSettingsOverride | undefined,
): Promise<ObservationCheckResult> => {
  assertObservationActive(signal);
  return runObservationJob(
    file,
    sealObservation(input),
    signal,
    { kind: 'check', settings },
    input.file,
  );
};

export const checkObservation = async (
  snapshot: Snapshot,
  settings: AshfoxSettingsOverride | undefined,
  signal: AbortSignal,
): Promise<ObservationCheckResult> => {
  const asset = await prepareObservation(snapshot, { spriteAudit: true, settings }, signal);
  const warnings =
    asset.product?.kind === 'vfx' ? vfxExportWarnings(asset.product) : (asset.warnings ?? []);
  // The model product's compiler seal is local to this worker.
  return { value: await inspect(asset), warnings };
};
