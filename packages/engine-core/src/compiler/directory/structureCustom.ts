import { StructureInputError } from '../../project/structure/contract';
import { assetImportResolver } from './imports';
import { buildHooksBoneContext } from '../../hooks/resolve';
import { measureModelParts } from '../../model/collider';
import { buildAssetProfile, FootprintBudget, assetProfileId } from '../assets/assetProfile';
import { buildModuleAliasMap, resolveDirectoryHooks } from './hooks';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { parseAssetSource } from '../../project/program/asset/parse';
import {
  parseFailureError,
  SourceFailureError,
  workspaceFailures,
} from '../../project/source/failure';
import { selectCustomEntry, withStandardAssets } from '../../project/directory/slice';
import { sealSelectedModels } from './modelWorkspace';
import { compileAssetWorkspaceEntry } from '../program/asset/compile';
import type { CachedCustomModel } from './cache';

/** Resolves either a virtual `"std/..."` import or a relative structure `.ashfox` path. */
export const resolveStructureImportPath = assetImportResolver(
  'structure.import',
  StructureInputError,
);

const resolveModelImport = (
  packages: DirectoryWorkspace['packages'],
  ownerPath: string,
  specifier: string,
): string | null => resolveWorkspaceImport(packages, ownerPath, specifier, true);

const parseAssetCached = (
  filePath: string,
  source: string,
  assetUnits?: Map<string, AssetSourceParseResult>,
): AssetSourceParseResult => {
  const cached = assetUnits?.get(filePath);
  if (cached) return cached;
  const parsed = parseAssetSource(source, filePath);
  assetUnits?.set(filePath, parsed);
  return parsed;
};

const visitReachableModel = (
  current: string,
  packages: DirectoryWorkspace['packages'],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  reachable: Set<string>,
  stack: string[],
  assetUnits?: Map<string, AssetSourceParseResult>,
): void => {
  if (reachable.has(current)) return;
  reachable.add(current);
  const file = filesByPath.get(current);
  const parsed = file ? parseAssetCached(current, file.source, assetUnits) : null;
  if (!parsed?.unit) return;
  for (const imp of parsed.unit.imports) {
    const target = resolveModelImport(packages, current, imp.path);
    if (target && !reachable.has(target)) stack.push(target);
  }
};

/** Returns structure custom-model sources not reachable from any independent model entry. */
export const collectStructureOnlyCustomPaths = (
  config: DirectoryWorkspace,
  modelEntryPaths: readonly string[],
  structureCustomPaths: ReadonlySet<string>,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  assetUnits?: Map<string, AssetSourceParseResult>,
): ReadonlySet<string> => {
  if (structureCustomPaths.size === 0) return structureCustomPaths;
  const reachable = new Set<string>();
  const stack = [...modelEntryPaths];
  while (stack.length > 0) {
    visitReachableModel(stack.pop()!, config.packages, filesByPath, reachable, stack, assetUnits);
  }
  return new Set([...structureCustomPaths].filter((p) => !reachable.has(p)));
};

const collectModelClosure = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  collected: Map<string, DirectoryFile>,
  packages: DirectoryWorkspace['packages'],
  assetUnits?: Map<string, AssetSourceParseResult>,
): void => {
  if (collected.has(entryPath)) return;
  const source = readSource(entryPath);
  if (source === undefined) throw new Error(`Missing custom model source: ${entryPath}`);
  const parsed = parseAssetCached(entryPath, source, assetUnits);
  if (!parsed.unit || parsed.diagnostics.length > 0) {
    throw parseFailureError(entryPath, parsed.diagnostics);
  }
  collected.set(entryPath, { path: entryPath, source });
  for (const imp of parsed.unit.imports) {
    const target = resolveModelImport(packages, entryPath, imp.path);
    // Let the sealed graph report unresolved specifiers at their source tokens.
    if (target) collectModelClosure(target, readSource, collected, packages, assetUnits);
  }
};

/** Compiles an imported custom `.ashfox` model and its closure for a structure entry. */
export const compileImportedModel = (
  modelPath: string,
  packages: DirectoryWorkspace['packages'],
  readSource: (path: string) => string | undefined,
  cache: Map<string, CachedCustomModel>,
  touched: Set<string>,
  assetUnits?: Map<string, AssetSourceParseResult>,
): CachedCustomModel => {
  const cached = cache.get(modelPath);
  if (cached) {
    for (const p of cached.closurePaths) touched.add(p);
    return cached;
  }
  const closure = new Map<string, DirectoryFile>();
  collectModelClosure(modelPath, readSource, closure, packages, assetUnits);
  const closurePaths = Object.freeze([...closure.keys()]);
  for (const p of closurePaths) touched.add(p);
  const entryUnit = parseAssetCached(modelPath, closure.get(modelPath)!.source, assetUnits).unit!;
  const selected = selectCustomEntry(
    withStandardAssets(packages, closurePaths),
    modelPath,
    entryUnit.id,
    closurePaths,
  );
  const sealed = sealSelectedModels(selected.packages, [...closure.values()]);
  if (!sealed.ok) throw new SourceFailureError(workspaceFailures(sealed.diagnostics, modelPath));
  const entry = {
    packageName: selected.packageName,
    entryName: selected.entryName,
  };
  const compiled = compileAssetWorkspaceEntry(sealed.value, entry);
  if (!compiled.ok)
    throw new SourceFailureError(workspaceFailures(compiled.diagnostics, modelPath));
  if (entryUnit.kind !== 'asset') throw new Error('Expected model entry: ' + modelPath);
  const { model } = compiled;
  const resolved = resolveDirectoryHooks(
    modelPath,
    closure,
    undefined,
    buildHooksBoneContext(model.scene.nodes),
    buildModuleAliasMap({ packages }),
  );
  if (resolved.failure) throw new SourceFailureError(resolved.failure.diagnostics);
  const profile = buildAssetProfile(
    assetProfileId(entry),
    entryUnit.traits,
    {
      kind: 'model',
      file: modelPath,
      parts: measureModelParts(model.scene),
      budget: new FootprintBudget(),
    },
    resolved.hooks,
  );
  const result = Object.freeze({ model, profile, closurePaths });
  cache.set(modelPath, result);
  return result;
};
