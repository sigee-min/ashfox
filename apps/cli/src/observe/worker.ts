import { runJob, BuildFailure, type Snapshot } from "@ashfox/asset-build";
import type { AshfoxSettingsOverride } from "@ashfox/engine-core";
import type {
  ObservationAction,
  ObservationCheckResult,
  ObservationJob,
  Prepared,
  PrepareOptions,
  SourceInput,
} from "./contract";
import { readObservationFileSnapshot, sealObservation } from "./prepare";

const runObservationJob = async <T>(
  file: string,
  sealed: Snapshot,
  signal: AbortSignal,
  action: ObservationAction,
  sourceFile?: string,
): Promise<T> => {
  if (signal.aborted)
    throw new BuildFailure("observe.cancelled", "Cancelled", 130);
  const observe: ObservationJob = { snapshot: sealed, action };
  const result = await runJob<T>(file, { observe }, signal);
  if (signal.aborted)
    throw new BuildFailure("observe.cancelled", "Cancelled", 130);
  if (
    sourceFile &&
    readObservationFileSnapshot(sourceFile).hash !== sealed.hash
  )
    throw new BuildFailure(
      "observe.stale",
      "Source changed during compilation",
      2,
    );
  return result;
};

export const prepareWorker = (
  file: string,
  sealed: Snapshot,
  signal: AbortSignal,
  options?: PrepareOptions,
  sourceFile?: string,
): Promise<Prepared> =>
  runObservationJob(
    file,
    sealed,
    signal,
    { kind: "prepare", options },
    sourceFile,
  );

export const checkWorker = (
  file: string,
  input: SourceInput,
  signal: AbortSignal,
  settings: AshfoxSettingsOverride | undefined,
): Promise<ObservationCheckResult> => {
  if (signal.aborted)
    throw new BuildFailure("observe.cancelled", "Cancelled", 130);
  return runObservationJob(
    file,
    sealObservation(input),
    signal,
    { kind: "check", settings },
    input.file,
  );
};
