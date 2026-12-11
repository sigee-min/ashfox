import { runJob, BuildFailure } from '@ashfox/asset-build';
import type { AshfoxSettingsOverride } from '@ashfox/engine-core';
import type {
  ObservationAction,
  ObservationCheckResult,
  ObservationJob,
  Prepared,
  PrepareOptions,
  SourceInput,
} from './contract';
import { readObservationFileSnapshot, sealObservation } from './prepare';

const runObservationJob = async <T>(
  file: string,
  input: SourceInput,
  signal: AbortSignal,
  action: ObservationAction,
): Promise<T> => {
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
  const sealed = sealObservation(input);
  const observe: ObservationJob = { snapshot: sealed, action };
  const result = await runJob<T>(file, { observe }, signal);
  if (signal.aborted) throw new BuildFailure('observe.cancelled', 'Cancelled', 130);
  if (input.file && readObservationFileSnapshot(input.file).hash !== sealed.hash)
    throw new BuildFailure('observe.stale', 'Source changed during compilation', 2);
  return result;
};

export const prepareWorker = (
  file: string,
  input: SourceInput,
  signal: AbortSignal,
  options?: PrepareOptions,
): Promise<Prepared> => runObservationJob(file, input, signal, { kind: 'prepare', options });

export const checkWorker = (
  file: string,
  input: SourceInput,
  signal: AbortSignal,
  settings: AshfoxSettingsOverride | undefined,
): Promise<ObservationCheckResult> =>
  runObservationJob(file, input, signal, { kind: 'check', settings });
