import {
  SDK_TARGETS,
  generateRuntimeSdk,
  parseHooksSource,
  type DirectoryFile,
  type GeneratedSdkFile,
  type HookSchemaDecl,
  type SdkManifestAsset,
  type SdkManifestInput,
  type SdkTarget,
} from '@ashfox/engine-core';
import { compareText } from '@ashfox/internal-contracts';
import { createPackBuilder } from '../packs/builder';
import { projectCatalogRuntimeAsset } from '../packs/runtimeProjector';
import type { Artifact, Catalog } from './contract';

export const normalizeSdkTargets = (targets: readonly SdkTarget[]): readonly SdkTarget[] => {
  const chosen = new Set(targets);
  return SDK_TARGETS.filter((target) => chosen.has(target));
};

const buildSdkManifest = (
  workspaceName: string,
  catalog: Catalog,
  artifacts: readonly Artifact[],
): SdkManifestInput => {
  const builder = createPackBuilder(workspaceName, catalog.assets, artifacts);
  const resolve = {
    readBytes: builder.maybeBytes,
    emitAssetPath: (catalogPath: string | undefined) => catalogPath,
  };
  const assets: SdkManifestAsset[] = [];
  for (const entry of catalog.assets) {
    const converted = projectCatalogRuntimeAsset(
      entry.id,
      entry,
      builder.sourceFiles(entry.id),
      resolve,
    );
    if (converted) assets.push(converted);
  }
  assets.sort((a, b) => compareText(a.id, b.id));
  return { name: workspaceName, assets };
};

const collectWorkspaceHookSchemas = (
  files: readonly DirectoryFile[],
): readonly HookSchemaDecl[] => {
  const schemaMap = new Map<string, HookSchemaDecl>();
  for (const file of files) {
    const parsed = parseHooksSource(file.source, file.path, { allowHostStatements: true });
    for (const schema of parsed.unit.schemas) {
      if (!schemaMap.has(schema.id)) schemaMap.set(schema.id, schema);
    }
  }
  return [...schemaMap.values()].sort((a, b) => compareText(a.id, b.id));
};

/** Generate deterministic runtime SDK files for the selected engine targets, including workspace hook schemas. */
export const generateBundleRuntimeSdk = (
  workspaceName: string,
  catalog: Catalog,
  artifacts: readonly Artifact[],
  targets: readonly SdkTarget[],
  files: readonly DirectoryFile[] = [],
): readonly GeneratedSdkFile[] => {
  const orderedTargets = normalizeSdkTargets(targets);
  if (orderedTargets.length === 0) return [];
  const manifest = buildSdkManifest(workspaceName, catalog, artifacts);
  const hookSchemas = collectWorkspaceHookSchemas(files);
  return orderedTargets.flatMap((target) =>
    generateRuntimeSdk(target, manifest, hookSchemas.length > 0 ? { hookSchemas } : undefined),
  );
};
