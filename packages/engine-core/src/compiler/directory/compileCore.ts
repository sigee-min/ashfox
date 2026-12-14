import { createRecordScope } from '../../project/stdlib/records';
import { diagnosticDetails } from '@ashfox/internal-contracts';
import { createCameraLookup, type DirectoryResources } from './resources';
import { AUDIO_POLICY } from '@ashfox/audio-core';
import { compareText } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { readDirectoryWorkspace } from '../../project/directory/read';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { SPRITE_POLICY } from '../../project/sprite/contract';
import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  collectModelCueTarget,
  validateDirectoryCueLinks,
  type WorkspaceCueModelTarget,
} from '../../project/workspace';
import { sha256Digest } from '../../provenance/digest';
import { resolveSettings, type AshfoxSettings, type AshfoxSettingsOverride } from '../../settings';
import type { StructureAuditEvaluator } from '../structure/contract';
import { createDirectoryWorkspaceCache, type DirectoryWorkspaceCache } from './cache';
import {
  declaredEntries,
  declaredFiles,
  entryKey,
  sortDirectoryProducts,
  type DirectoryEntry as Entry,
} from './checks';
import {
  buildModuleAliasMap,
  collectHookModuleClosure,
  checkDirectoryModularity,
  directoryCompilationExportsCheck,
} from './hooks';
import { validateCanonicalLayout } from './layout';
import { compileModels } from './models';
import {
  compileFailure,
  createDomainCompileContext,
  NON_WORLD_ENTRY_COMPILERS,
  resolveDomainKind,
  runDomainEntry,
  type DirectoryDiagnostic,
  type DomainEntryCompiler,
  type EntryOutput,
  type EntryProductBase,
  type NonWorldDirectoryProduct,
} from './registry';
import { vfxExportWarnings } from './vfx';

export type { NonWorldDirectoryProduct };

interface DirectoryWarning {
  readonly severity: 'warning';
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint?: string;
}

export type DirectoryCompilationOf<TProduct extends EntryProductBase> =
  | {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly sourceHash: string;
      readonly buildKey: string;
      readonly products: readonly TProduct[];
      readonly warnings?: readonly DirectoryWarning[];
    }
  | { readonly ok: false; readonly diagnostics: readonly DirectoryDiagnostic[] };

type DirectoryFailure = {
  readonly ok: false;
  readonly diagnostics: readonly DirectoryDiagnostic[];
};
type Files = ReadonlyMap<string, DirectoryFile>;

export interface DirectoryWorldExtension<
  TWorld extends EntryProductBase & { readonly kind: 'world' },
> {
  readonly compiler: DomainEntryCompiler<'world', NonWorldDirectoryProduct | TWorld>;
  readonly compileModels: (
    config: DirectoryWorkspace,
    files: readonly DirectoryFile[],
    filesByPath: Files,
    output: EntryOutput<NonWorldDirectoryProduct | TWorld>,
    resources: DirectoryResources,
  ) => ReturnType<typeof compileModels>;
}

export const entryTopKind = (
  filePath: string,
  filesByPath: Files,
  cache?: DirectoryWorkspaceCache,
): string | undefined => {
  if (cache?.topKinds.has(filePath)) return cache.topKinds.get(filePath);
  const kind = lexProgramSource(filesByPath.get(filePath)!.source).tokens[2]?.value;
  cache?.topKinds.set(filePath, kind);
  return kind;
};

const entryRecords = (
  packages: DirectoryWorkspace['packages'],
  files: Files,
  cache?: DirectoryWorkspaceCache,
) => {
  const aliases = buildModuleAliasMap({ packages });
  return (entry: string) =>
    createRecordScope(
      collectHookModuleClosure([entry], files, aliases),
      (path) => files.get(path)?.source,
      undefined,
      cache?.recordModules,
    );
};

const domainsWithRecords = new Set<string | undefined>(['world', 'structure']);
const runEntryLoop = <
  TProduct extends NonWorldDirectoryProduct | (EntryProductBase & { readonly kind: 'world' }),
>(
  entries: readonly Entry[],
  kinds: ReadonlyMap<string, string | undefined>,
  packages: DirectoryWorkspace['packages'],
  filesByPath: Files,
  evaluateStructureAudit: StructureAuditEvaluator,
  resources: DirectoryResources,
  settings: AshfoxSettingsOverride | undefined,
  worldCompiler?: DomainEntryCompiler<'world', TProduct>,
): EntryOutput<TProduct> | DirectoryFailure => {
  const output: EntryOutput<TProduct> = {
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
    resources,
    settings,
  );
  const recordsFor = entryRecords(packages, filesByPath, resources.cache);
  for (const e of entries) {
    const domainKind = resolveDomainKind(kinds.get(e.path));
    if (!domainsWithRecords.has(domainKind)) recordsFor(e.path);
    if (!domainKind) {
      output.modelEntries.push(e);
      continue;
    }
    if (domainKind === 'world') {
      if (!worldCompiler) {
        throw new Error(`World entries require the world build entry: ${e.path}`);
      }
      const failure = runDomainEntry(worldCompiler, e, ctx, output);
      if (failure) return failure;
      continue;
    }
    const compiler = NON_WORLD_ENTRY_COMPILERS[domainKind] as DomainEntryCompiler<
      typeof domainKind,
      TProduct
    >;
    const failure = runDomainEntry(compiler, e, ctx, output);
    if (failure) return failure;
  }
  return output;
};

const evaluateCueLinks = (
  config: DirectoryWorkspace,
  products: readonly (NonWorldDirectoryProduct | (EntryProductBase & { readonly kind: 'world' }))[],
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
        ...diagnosticDetails(d),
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
      ...diagnosticDetails(d),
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
  world: AshfoxSettings['world'] | undefined,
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
      ':directory-v2' +
      (world ? canonicalJsonString(world) : ''),
  );
  return { sourceHash, buildKey };
};

export const prepareWorkspaceInputs = (
  configuration: string,
  files: readonly DirectoryFile[],
  useCache: boolean,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
) => {
  const config = readDirectoryWorkspace(configuration);
  const effectiveSettings = resolveSettings(config.settings, settings);
  const filesByPath = declaredFiles(config, files, virtualLibraries);
  const effectiveFiles = [...filesByPath.values()];
  const entries = declaredEntries(config);
  const cache = useCache ? createDirectoryWorkspaceCache() : undefined;
  validateCanonicalLayout(
    config,
    filesByPath,
    entries.map((e) => e.path),
    cache,
  );
  const failure = checkDirectoryModularity(effectiveFiles);
  return {
    failure,
    config,
    effectiveSettings,
    effectiveFiles,
    filesByPath,
    entries,
    cache,
    cameraFor: createCameraLookup(),
  };
};

export const compileDirectoryCore = <
  TWorld extends EntryProductBase & { readonly kind: 'world' } = never,
>(
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache: boolean,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
  worldExtension?: DirectoryWorldExtension<TWorld>,
): DirectoryCompilationOf<NonWorldDirectoryProduct | TWorld> => {
  const prep = prepareWorkspaceInputs(configuration, files, useCache, virtualLibraries, settings);
  if (prep.failure) return prep.failure;
  const { config, effectiveSettings, effectiveFiles, filesByPath, entries, cache } = prep;
  const kinds = new Map(entries.map((e) => [e.path, entryTopKind(e.path, filesByPath, cache)]));
  const output = runEntryLoop<NonWorldDirectoryProduct | TWorld>(
    entries,
    kinds,
    config.packages,
    filesByPath,
    evaluateStructureAudit,
    prep,
    effectiveSettings,
    worldExtension?.compiler,
  );
  if ('ok' in output) return output;
  const compileEntryModels = worldExtension?.compileModels ?? compileModels;
  const modelFailure = compileEntryModels(config, effectiveFiles, filesByPath, output, prep);
  if (modelFailure) return modelFailure;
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
  const { sourceHash, buildKey } = computeDirectoryBuildIdentity(
    config,
    effectiveFiles,
    products.some((p) => p.kind === 'world') ? effectiveSettings.world : undefined,
  );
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

export const compileNonWorldDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilationOf<NonWorldDirectoryProduct> => {
  try {
    return compileDirectoryCore<never>(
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
