import {
  SDK_TARGETS,
  generateRuntimeSdk,
  type GeneratedSdkFile,
  type HookSchemaDecl,
  type SdkTarget,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import type { Catalog } from './contract';

export const normalizeSdkTargets = (targets: readonly SdkTarget[]): readonly SdkTarget[] => {
  const chosen = new Set(targets);
  return SDK_TARGETS.filter((target) => chosen.has(target));
};

/** Generate deterministic runtime SDK files for the selected engine targets, including workspace hook schemas. */
export const generateBundleRuntimeSdk = (
  catalog: Catalog,
  targets: readonly SdkTarget[],
  hookSchemas: readonly HookSchemaDecl[],
): readonly GeneratedSdkFile[] => {
  const orderedTargets = normalizeSdkTargets(targets);
  if (orderedTargets.length === 0) return [];
  const assetIds = catalog.assets
    .filter((entry) => entry.kind !== 'pack')
    .map((entry) => entry.id)
    .sort(compareText);
  return orderedTargets.flatMap((target) =>
    generateRuntimeSdk(target, assetIds, hookSchemas.length > 0 ? { hookSchemas } : undefined),
  );
};
