import { attachPreviewCameras } from '../camera/views';
import { AUDIO_POLICY } from '@ashfox/audio-core';
import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { readDirectoryWorkspace } from '../../project/directory/read';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { SPRITE_POLICY } from '../../project/sprite/contract';
import { mergeVirtualLibraryFiles } from '../../project/stdlib/resolve';
import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  collectModelCueTarget,
  validateDirectoryCueLinks,
  type WorkspaceCueModelTarget,
  type WorkspaceEntrySelector,
} from '../../project/workspace';
import { sha256Digest } from '../../provenance/digest';
import type { WorldSourceUnit } from '../../project/world';
import { resolveSettings, type AshfoxSettingsOverride } from '../../settings';
import type { WorldProduct } from '../world';
import type { StructureAuditEvaluator } from '../structure/contract';
import { createDirectoryWorkspaceCache, type DirectoryWorkspaceCache } from './cache';
import {
  declaredEntries,
  declaredFiles,
  entryKey,
  sortDirectoryProducts,
  type DirectoryEntry as Entry,
} from './checks';
import { checkDirectoryModularity, directoryCompilationExportsCheck } from './hooks';
import { validateCanonicalLayout } from './layout';
import { compileModels } from './models';
import {
  compileFailure,
  createDomainCompileContext,
  DOMAIN_ENTRY_COMPILERS,
  resolveDomainKind,
  runDomainEntry,
  type DirectoryDiagnostic,
  type DirectoryProduct,
  type EntryOutput,
} from './registry';
import { vfxExportWarnings } from './vfx';
import { attachDirectoryWorldModels, prepareDirectoryWorld } from './world';

export type { DirectoryProduct };

interface DirectoryWarning {
  readonly severity: 'warning';
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint?: string;
}

type DirectoryCompilation =
  | {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly sourceHash: string;
      readonly buildKey: string;
      readonly products: readonly DirectoryProduct[];
      readonly warnings?: readonly DirectoryWarning[];
    }
  | { readonly ok: false; readonly diagnostics: readonly DirectoryDiagnostic[] };

type DirectoryFailure = Extract<DirectoryCompilation, { readonly ok: false }>;

type Files = ReadonlyMap<string, DirectoryFile>;

const entryTopKind = (
  filePath: string,
  filesByPath: Files,
  cache?: DirectoryWorkspaceCache,
): string | undefined => {
  if (cache?.topKinds.has(filePath)) return cache.topKinds.get(filePath);
  const kind = lexProgramSource(filesByPath.get(filePath)!.source).tokens[2]?.value;
  cache?.topKinds.set(filePath, kind);
  return kind;
};

const runEntryLoop = (
  entries: readonly Entry[],
  kinds: ReadonlyMap<string, string | undefined>,
  packages: DirectoryWorkspace['packages'],
  filesByPath: Files,
  evaluateStructureAudit: StructureAuditEvaluator,
  cache: DirectoryWorkspaceCache | undefined,
  settings?: AshfoxSettingsOverride,
): EntryOutput | DirectoryFailure => {
  const output: EntryOutput = {
    products: [],
    nonModelPaths: new Set(),
    structureCustomPaths: new Set(),
    modelEntries: [],
  };
  const ctx = createDomainCompileContext(
    entries,
    kinds,
    packages,
    filesByPath,
    evaluateStructureAudit,
    output.nonModelPaths,
    cache,
    settings,
  );
  for (const e of entries) {
    const domainKind = resolveDomainKind(kinds.get(e.path));
    if (!domainKind) {
      output.modelEntries.push(e);
      continue;
    }
    const failure = runDomainEntry(DOMAIN_ENTRY_COMPILERS[domainKind], e, ctx, output);
    if (failure) return failure;
  }
  return output;
};

/** Compiles sprite, structure, sound, and vfx entries in declaration order and defers models. */
const compileEntries = (
  entries: readonly Entry[],
  packages: DirectoryWorkspace['packages'],
  filesByPath: Files,
  evaluateStructureAudit: StructureAuditEvaluator,
  cache?: DirectoryWorkspaceCache,
  settings?: AshfoxSettingsOverride,
): EntryOutput | DirectoryFailure => {
  const kinds = new Map(entries.map((e) => [e.path, entryTopKind(e.path, filesByPath, cache)]));
  return runEntryLoop(
    entries,
    kinds,
    packages,
    filesByPath,
    evaluateStructureAudit,
    cache,
    settings,
  );
};

const evaluateCueLinks = (
  config: DirectoryWorkspace,
  products: readonly DirectoryProduct[],
): { readonly ok: true; readonly warnings: readonly DirectoryWarning[] } | DirectoryFailure => {
  const sounds: string[] = [];
  const vfx: string[] = [];
  const models: WorkspaceCueModelTarget[] = [];
  for (const p of products) {
    if (p.kind === 'sound') sounds.push(p.entry.entryName);
    else if (p.kind === 'vfx') vfx.push(p.vfx.name, p.entry.entryName);
    else if (p.kind === 'model') {
      models.push(
        collectModelCueTarget(
          p.entry.entryName,
          p.sourcePath,
          p.model,
          p.hooks,
          p.telemetry?.anchors?.map((a) => a.id),
        ),
      );
    }
  }
  const diagnostics = validateDirectoryCueLinks(config, { sounds, vfx, models });
  const errors = diagnostics.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    return {
      ok: false,
      diagnostics: errors.map((d) => ({
        code: d.code,
        file: d.source?.path ?? '.ashfoxworkspace',
        message: d.message,
        ...(d.hint !== undefined ? { hint: d.hint } : {}),
      })),
    };
  }
  return {
    ok: true,
    warnings: diagnostics.map((d) => ({
      severity: 'warning' as const,
      code: d.code,
      file: d.source?.path ?? '.ashfoxworkspace',
      message: d.message,
      ...(d.hint !== undefined ? { hint: d.hint } : {}),
    })),
  };
};

/** The one source-hash and build-key authority for directory workspaces (engine and node planner). */
export const computeDirectoryBuildIdentity = (
  config: DirectoryWorkspace,
  effectiveFiles: readonly DirectoryFile[],
): { readonly sourceHash: string; readonly buildKey: string } => {
  const sourceHash = sha256Digest(
    canonicalJsonString({
      config,
      files: [...effectiveFiles].sort((a, b) => compareText(a.path, b.path)),
    }),
  );
  const buildKey = sha256Digest(
    sourceHash +
      SPRITE_POLICY +
      AUDIO_POLICY +
      ASHFOX_WORKSPACE_COMPILER_FINGERPRINT +
      ':directory-v2',
  );
  return { sourceHash, buildKey };
};

const resolveWorkspaceSettings = (
  config: DirectoryWorkspace,
  settings?: AshfoxSettingsOverride,
): AshfoxSettingsOverride | undefined =>
  config.settings || settings ? resolveSettings(config.settings, settings) : undefined;

const prepareWorkspaceInputs = (
  configuration: string,
  files: readonly DirectoryFile[],
  useCache: boolean,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
) => {
  const config = readDirectoryWorkspace(configuration);
  const effectiveSettings = resolveWorkspaceSettings(config, settings);
  const effectiveFiles = mergeVirtualLibraryFiles(files, virtualLibraries, (path, source) => ({
    path,
    source,
  }));
  const filesByPath = declaredFiles(config, effectiveFiles);
  const entries = declaredEntries(config);
  const cache = useCache ? createDirectoryWorkspaceCache() : undefined;
  validateCanonicalLayout(
    config,
    filesByPath,
    entries.map((e) => e.path),
    cache,
  );
  const failure = checkDirectoryModularity(effectiveFiles);
  return { failure, config, effectiveSettings, effectiveFiles, filesByPath, entries, cache };
};

const compileDirectory = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache: boolean,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilation => {
  const prep = prepareWorkspaceInputs(configuration, files, useCache, virtualLibraries, settings);
  if (prep.failure) return prep.failure;
  const { config, effectiveSettings, effectiveFiles, filesByPath, entries, cache } = prep;
  const output = compileEntries(
    entries,
    config.packages,
    filesByPath,
    evaluateStructureAudit,
    cache,
    effectiveSettings,
  );
  if ('ok' in output) return output;
  const modelFailure = compileModels(config, effectiveFiles, filesByPath, output, cache);
  if (modelFailure) return modelFailure;
  attachDirectoryWorldModels(output.products);
  const productsByEntry = new Map(output.products.map((p) => [entryKey(p.entry), p]));
  directoryCompilationExportsCheck(
    config,
    productsByEntry,
    (entry) => {
      const p = productsByEntry.get(entryKey(entry));
      return p?.kind === 'sound' ? p.sounds : undefined;
    },
    entryKey,
  );
  const products = sortDirectoryProducts(output.products);
  const cueCheck = evaluateCueLinks(config, products);
  if (!cueCheck.ok) return cueCheck;
  const { sourceHash, buildKey } = computeDirectoryBuildIdentity(config, effectiveFiles);
  const warnings = [
    ...cueCheck.warnings,
    ...products.flatMap((p) => (p.kind === 'vfx' ? vfxExportWarnings(p) : [])),
  ];
  return {
    ok: true,
    config,
    sourceHash,
    buildKey,
    products: Object.freeze(products),
    ...(warnings.length > 0 ? { warnings: Object.freeze(warnings) } : {}),
  };
};

type PreparedWorldWorkspace =
  | {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly entry: WorkspaceEntrySelector;
      readonly sourcePath: string;
      readonly declarations: AssetDeclarations;
      readonly unit: WorldSourceUnit;
      readonly world: WorldProduct;
    }
  | DirectoryFailure;

export const prepareWorldWorkspaceEntry = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): PreparedWorldWorkspace => {
  try {
    const prep = prepareWorkspaceInputs(configuration, files, false, virtualLibraries, settings);
    if (prep.failure) return prep.failure;
    const { config, effectiveSettings, filesByPath, entries } = prep;
    const target = entries[0]!;
    if (entries.length !== 1 || entryTopKind(target.path, filesByPath) !== 'world') {
      throw new Error('Expected single world workspace entry');
    }
    const prepared = prepareDirectoryWorld(
      filesByPath,
      target.path,
      config.packages,
      effectiveSettings,
    );
    if (prepared.unit.id !== target.entry.entryName) {
      throw new Error(`Entry name must match world id: ${target.path}`);
    }
    const declarations = attachPreviewCameras(
      validateAssetDeclarations(
        'world',
        prepared.unit.outputs,
        prepared.unit.previews,
        target.path,
      ),
      prepared.world.cameraViews,
    );
    return {
      ok: true,
      config,
      entry: target.entry,
      sourcePath: target.path,
      declarations,
      unit: prepared.unit,
      world: prepared.world,
    };
  } catch (error) {
    return compileFailure(error);
  }
};

export const compileDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilation => {
  try {
    return compileDirectory(
      configuration,
      files,
      evaluateStructureAudit,
      useCache,
      virtualLibraries,
      settings,
    );
  } catch (error) {
    return compileFailure(error);
  }
};
