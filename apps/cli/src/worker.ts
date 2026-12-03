import { runJob, type Snapshot, type CompiledBundle } from '@ashfox/asset-build';
import type { HookBindingTarget, SdkTarget } from '@ashfox/engine-core';
export const runWorker = (
  file: string,
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  noCache = false,
  bindings?: readonly HookBindingTarget[],
  sdk?: readonly SdkTarget[],
): Promise<CompiledBundle> => runJob(file, { snapshot, toolchain, noCache, bindings, sdk }, signal);
