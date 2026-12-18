import { AUDIO_POLICY, SOUND_UNIT_SOURCE } from '@ashfox/audio-core';
import { compareText, diagnosticDetails, utf8ContractByteLength } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import type { HookDiagnostic, HooksDocument, HookTransformContext } from '../../hooks/contract';
import { checkWorkspaceModularity } from '../../hooks/modularityGuard';
import { normalizeWorkspacePath } from '../../hooks/modularityScan';
import { compileHooksForWorkspaceFile, hasHooksContent } from '../../hooks/resolve';
import type { CompiledModel } from '../../model/compiled';
import type { TextureAsset } from '../../model/texture';
import { validateLayoutFiles } from '../../project/directory/canonicalLayout';
import {
  joinPackagePath,
  resolveWorkspaceImport,
  workspaceEntryDeclarations,
} from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { AssetDeclarations } from '../../project/directory/declarations';
import { supportsDeliveryFormat } from '../../project/directory/delivery';
import { validateLayoutGraph } from '../../project/directory/layoutGraph';
import { previewCameraAliases, type RawDeclaredPreview } from '../../project/directory/previewDecl';
import { isDirectorySource, readDirectoryWorkspace } from '../../project/directory/read';
import {
  inspectLayoutSource,
  type NativeSourceCache,
  type NativeSourceMetadata,
} from '../../project/directory/source';
import { programTopKind } from '../../project/program/syntax/lex';
import {
  SourceFailureError,
  sourceFailures,
  sourceLocation,
  type SourceFailure,
} from '../../project/source/failure';
import { SPRITE_POLICY } from '../../project/sprite/contract';
import { INDEX_PATH, modelDefaults, standardPath } from '../../project/stdlib/defaults';
import { mergeVirtualLibraryFiles } from '../../project/stdlib/imports';
import {
  createRecordScope,
  type RecordModuleCache,
  type RecordRegistry,
} from '../../project/stdlib/records';
import {
  extractSourceImports,
  isStdLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../project/stdlib/resolve';
import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  type WorkspaceEntrySelector,
} from '../../project/workspace';
import { isSourcePath } from '../../project/workspace/path';
import { sha256Digest } from '../../provenance/digest';
import { resolveSettings, type AshfoxSettings, type AshfoxSettingsOverride } from '../../settings';
import { createPropMeasure } from '../assets/assetProfile';
import type { AssetProfile } from '../assets/contract';
import { createCameraResolver, type CameraResolver } from '../camera/views';
import type { SpriteBuild } from '../sprite/contract';
import type { EvaluatedStructureResult } from '../structure/contract';

export type FilesByPath = ReadonlyMap<string, DirectoryFile>;
export type DirectoryEntry = { readonly entry: WorkspaceEntrySelector; readonly path: string };

export interface DirectoryFailure {
  readonly ok: false;
  readonly diagnostics: readonly SourceFailure[];
}

export interface DirectoryWarning {
  readonly severity: 'warning';
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint?: string;
}

export interface EntryProductBase {
  readonly entry: WorkspaceEntrySelector;
  readonly sourcePath: string;
  readonly declarations: AssetDeclarations;
  readonly hooks?: HooksDocument;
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
  | DirectoryFailure;

/** Count LF-delimited lines with non-whitespace content, as with split and trim. */
export const countNonEmptySourceLines = (source: string): number => {
  const nonEmptyLine = /\S[^\n]*/gu;
  let count = 0;
  while (nonEmptyLine.test(source)) count += 1;
  return count;
};

export interface CachedCustomModel {
  readonly profile: AssetProfile;
  readonly model: CompiledModel;
  readonly closurePaths: readonly string[];
}

export interface SpriteModuleLookup {
  readonly importTargets: ReadonlyMap<string, string>;
  readonly declIds: Readonly<Record<'masks' | 'materials', ReadonlySet<string>>>;
  readonly exported: Readonly<Record<'masks' | 'materials', readonly Record<string, unknown>[]>>;
}

interface CachedSprite {
  readonly result: Extract<SpriteBuild, { ok: true }>;
  readonly paths: readonly string[];
  readonly canvas: unknown;
}

export interface SpriteWorkspaceCache {
  readonly spriteUnits: NativeSourceCache['spriteUnits'];
  readonly spriteLookups: Map<string, SpriteModuleLookup>;
  readonly spriteSymbols: Map<string, string>;
  readonly spriteProducts: Map<string, CachedSprite>;
}

export interface DirectoryWorkspaceCache extends NativeSourceCache, SpriteWorkspaceCache {
  readonly recordModules: RecordModuleCache;
  readonly inspected: Map<string, NativeSourceMetadata>;
  readonly measureProp: ReturnType<typeof createPropMeasure>;
  readonly customModels: Map<string, CachedCustomModel>;
  readonly evaluatedGrids: Map<string, EvaluatedStructureResult>;
  readonly tileTextures: Map<string, TextureAsset>;
}

export interface DirectoryResources {
  readonly cameraFor: (files: FilesByPath, records?: RecordRegistry) => CameraResolver;
  readonly cache?: DirectoryWorkspaceCache;
}

// --- Workspace source-verified parse caches & edge index ---

const unitSources = new WeakMap<object, string>();
const topKindEntries = new WeakMap<
  Map<string, string | undefined>,
  Map<string, { readonly source: string; readonly kind: string | undefined }>
>();
const edgeCacheByPackages = new WeakMap<
  DirectoryWorkspace['packages'],
  Map<string, string | null>
>();
const aliasCacheByPackages = new WeakMap<
  DirectoryWorkspace['packages'],
  ReadonlyMap<string, string>
>();

const unitSourceOf = (unit: object): string | undefined =>
  unitSources.get(unit) ?? (unit as { readonly [SOUND_UNIT_SOURCE]?: string })[SOUND_UNIT_SOURCE];

export const readUnit = <T extends object>(
  units: Map<string, T> | undefined,
  parse: (source: string, path: string) => T,
  source: string,
  path: string,
): T => {
  const cached = units?.get(path);
  if (cached && unitSourceOf(cached) === source) return cached;
  const unit = parse(source, path);
  if (units) {
    units.set(path, unit);
    unitSources.set(unit, source);
  }
  return unit;
};

export const readTopKind = (
  filePath: string,
  source: string,
  topKinds?: Map<string, string | undefined>,
): string | undefined => {
  if (!topKinds) return programTopKind(source);
  let entries = topKindEntries.get(topKinds);
  const cached = entries?.get(filePath);
  if (
    cached &&
    cached.source === source &&
    topKinds.has(filePath) &&
    topKinds.get(filePath) === cached.kind
  ) {
    return cached.kind;
  }
  const kind = programTopKind(source);
  topKinds.set(filePath, kind);
  if (!entries) {
    entries = new Map();
    topKindEntries.set(topKinds, entries);
  }
  entries.set(filePath, { source, kind });
  return kind;
};

export const entryTopKind = (
  filePath: string,
  filesByPath: FilesByPath,
  cache?: Pick<DirectoryWorkspaceCache, 'topKinds'>,
): string | undefined => readTopKind(filePath, filesByPath.get(filePath)!.source, cache?.topKinds);

export const inspectCachedSource = (
  source: string,
  filePath: string,
  cache?: DirectoryWorkspaceCache,
): NativeSourceMetadata =>
  readUnit(cache?.inspected, (s, p) => inspectLayoutSource(s, p, cache), source, filePath);

export const resolveCachedImport = (
  packages: DirectoryWorkspace['packages'],
  owner: string,
  specifier: string,
  allowPackage: boolean,
): string | null => {
  let edges = edgeCacheByPackages.get(packages);
  if (!edges) {
    edges = new Map();
    edgeCacheByPackages.set(packages, edges);
  }
  const key = `${allowPackage ? '1' : '0'}\u0000${owner}\u0000${specifier}`;
  const hit = edges.get(key);
  if (hit !== undefined) return hit;
  const resolved = resolveWorkspaceImport(packages, owner, specifier, allowPackage);
  edges.set(key, resolved);
  return resolved;
};

export const createSpriteWorkspaceCache = (): SpriteWorkspaceCache => ({
  spriteUnits: new Map(),
  spriteLookups: new Map(),
  spriteSymbols: new Map(),
  spriteProducts: new Map(),
});

export const createDirectoryWorkspaceCache = (): DirectoryWorkspaceCache => ({
  readUnit,
  readTopKind,
  recordModules: new Map(),
  topKinds: new Map(),
  inspected: new Map(),
  soundUnits: new Map(),
  vfxUnits: new Map(),
  worldUnits: new Map(),
  structureUnits: new Map(),
  ...createSpriteWorkspaceCache(),
  assetUnits: new Map(),
  measureProp: createPropMeasure(),
  customModels: new Map(),
  evaluatedGrids: new Map(),
  tileTextures: new Map(),
});

// --- Entry keys, source budgets and declared workspace closure ---

export const entryKey = (entry: {
  readonly packageName: string;
  readonly entryName: string;
}): string => JSON.stringify([entry.packageName, entry.entryName]);

export const sortDirectoryProducts = <
  T extends { readonly entry: { readonly packageName: string; readonly entryName: string } },
>(
  products: T[],
): T[] => products.sort((a, b) => compareText(entryKey(a.entry), entryKey(b.entry)));

export const MAX_WORKSPACE_FILES = 512;
export const MAX_STD_FILES = 1024;
export const MAX_WORKSPACE_SOURCE_BYTES = 8 * 1024 * 1024;

const budgetExceeded = (): never => {
  throw new SourceFailureError([
    {
      code: 'source.budget',
      file: '.ashfoxworkspace',
      message: 'Workspace source budget exceeded',
    },
  ]);
};

const bundledSourceAt = (
  path: string,
  bundled?: ReadonlyMap<string, string>,
): string | undefined => {
  const spec = virtualLibrarySpecifierFromPath(path);
  return spec === null ? undefined : bundled?.get(spec);
};

const assertWorkspacePathCount = (
  files: readonly DirectoryFile[],
  bundled?: ReadonlyMap<string, string>,
): void => {
  let workspaceFiles = 0;
  for (const { path } of files) {
    if (bundledSourceAt(path, bundled) === undefined && ++workspaceFiles > MAX_WORKSPACE_FILES) {
      budgetExceeded();
    }
  }
};

export const assertSourceBudget = (
  files: readonly DirectoryFile[],
  bundledLibraries?: ReadonlyMap<string, string>,
): ((bundledSource: string) => void) => {
  if (files.length > MAX_WORKSPACE_FILES + MAX_STD_FILES) budgetExceeded();
  if (files.length > MAX_WORKSPACE_FILES) assertWorkspacePathCount(files, bundledLibraries);
  const remainingFiles = { workspace: MAX_WORKSPACE_FILES, stdlib: MAX_STD_FILES };
  let remainingBytes = MAX_WORKSPACE_SOURCE_BYTES;
  const consume = (source: string, budget: 'workspace' | 'stdlib') => {
    if (remainingFiles[budget] === 0) budgetExceeded();
    const bytes = utf8ContractByteLength(source, remainingBytes);
    if (bytes > remainingBytes) budgetExceeded();
    remainingFiles[budget] -= 1;
    remainingBytes -= bytes;
  };
  for (const file of files) {
    consume(
      file.source,
      file.source === bundledSourceAt(file.path, bundledLibraries) ? 'stdlib' : 'workspace',
    );
  }
  return (bundledSource) => consume(bundledSource, 'stdlib');
};

export const declaredFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  bundledLibraries: ReadonlyMap<string, string> | undefined = virtualLibraries,
): FilesByPath => {
  const consumeBundled = assertSourceBudget(files, bundledLibraries);
  const effectiveFiles = mergeVirtualLibraryFiles(files, virtualLibraries, (path, source) => {
    consumeBundled(source);
    return { path, source };
  });
  const declared = new Set(
    config.packages.flatMap((p) =>
      [...p.manifest.entries, ...p.manifest.modules].map((e) => joinPackagePath(p.root, e.path)),
    ),
  );
  const seen = new Set<string>();
  const filesByPath = new Map<string, DirectoryFile>();
  for (const f of effectiveFiles) {
    const folded = f.path.toLowerCase();
    const accepted =
      isSourcePath(f.path) &&
      !seen.has(folded) &&
      (isStdLibraryLogicalPath(f.path) ||
        (declared.has(f.path) && isDirectorySource(config, f.path)));
    if (!accepted) {
      throw new SourceFailureError([
        {
          code: 'source.invalid',
          file: f.path,
          message: 'Undeclared, ignored or duplicate source: ' + f.path,
        },
      ]);
    }
    seen.add(folded);
    filesByPath.set(f.path, f);
  }
  for (const p of declared) {
    if (!filesByPath.has(p)) {
      throw new SourceFailureError([
        { code: 'source.missing', file: p, message: 'Missing source: ' + p },
      ]);
    }
  }
  return filesByPath;
};

// --- Layout inspection and unified import closure traversal ---

const validateCanonicalLayout = (
  config: DirectoryWorkspace,
  filesByPath: FilesByPath,
  entryPaths: readonly string[],
  cache?: DirectoryWorkspaceCache,
): void => {
  if (config.name === 'standalone') return;
  const inspected = new Map<string, NativeSourceMetadata>();
  const fileViolation = validateLayoutFiles(filesByPath, (file, path) => {
    const meta = inspectCachedSource(file.source, path, cache);
    inspected.set(path, meta);
    return meta;
  });
  const violation = fileViolation ?? validateLayoutGraph(inspected, entryPaths, config.packages);
  if (violation) throw new Error(`${violation.path}: ${violation.code}: ${violation.message}`);
};

const walkFileClosure = (
  filesByPath: FilesByPath,
  roots: readonly string[],
  edgesOf: (path: string, file: DirectoryFile) => Iterable<string | null | undefined>,
): Set<string> => {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const file = seen.has(cur) ? undefined : filesByPath.get(cur);
    if (!file) continue;
    seen.add(cur);
    for (const target of edgesOf(cur, file)) {
      if (target && !seen.has(target) && filesByPath.has(target)) stack.push(target);
    }
  }
  return seen;
};

export const collectImportDependencyPaths = (
  filesByPath: FilesByPath,
  roots: readonly string[],
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
): Set<string> =>
  walkFileClosure(filesByPath, roots, (cur, file) =>
    inspectCachedSource(file.source, cur, cache).imports.map((spec) =>
      resolveCachedImport(packages, cur, spec, true),
    ),
  );

export const buildModuleAliasMap = (
  config: Pick<DirectoryWorkspace, 'packages'>,
): ReadonlyMap<string, string> => {
  const cached = aliasCacheByPackages.get(config.packages);
  if (cached) return cached;
  const aliases = new Map<string, string>();
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const subpath = mod.subpath.replace(/^\.\//u, '');
      const fullPath = normalizeWorkspacePath(joinPackagePath(pkg.root, mod.path));
      aliases.set(`${pkg.name}/${subpath}`, fullPath);
    }
  }
  aliasCacheByPackages.set(config.packages, aliases);
  return aliases;
};

export const collectHookModuleClosure = (
  entryPaths: readonly string[],
  filesByPath: FilesByPath,
  packages: DirectoryWorkspace['packages'],
): ReadonlySet<string> =>
  walkFileClosure(filesByPath, entryPaths, (cur, file) =>
    (cur === INDEX_PATH ? modelDefaults(file.source) : extractSourceImports(file.source)).map(
      (spec) => resolveCachedImport(packages, cur, spec, true),
    ),
  );

// --- Camera lookup and preview camera scope ---

export const cameraPath = (files: FilesByPath) =>
  standardPath((path) => files.get(path)?.source, 'camera');

export const createCameraLookup = (): DirectoryResources['cameraFor'] => {
  const resolvers = new Map<string, CameraResolver>();
  return (files, records) => {
    const file = cameraPath(files);
    const source = files.get(file)?.source;
    if (records?.all('camera_preset').some((row) => row.file !== file)) {
      return createCameraResolver(source, file, records);
    }
    const key = JSON.stringify([file, source]);
    let resolver = resolvers.get(key);
    if (!resolver) {
      resolver = createCameraResolver(source, file);
      resolvers.set(key, resolver);
    }
    return resolver;
  };
};

export const previewCamera = (
  { cameraFor, cache }: DirectoryResources,
  { filesByPath, packages }: { filesByPath: FilesByPath; packages: DirectoryWorkspace['packages'] },
  file: string,
  unit: {
    previews: readonly RawDeclaredPreview[];
    imports: readonly { path: string; alias: string }[];
  },
) => {
  const aliases = previewCameraAliases(unit.previews);
  if (!aliases.size) return cameraFor(filesByPath);
  const imports = unit.imports.flatMap(({ alias, path }) => {
    if (!aliases.has(alias)) return [];
    const target = resolveCachedImport(packages, file, path, true);
    return target ? [{ alias, path, target }] : [];
  });
  const paths = [cameraPath(filesByPath), ...imports.map((i) => i.target)];
  const scope = createRecordScope(
    paths,
    (path) => filesByPath.get(path)?.source,
    undefined,
    cache?.recordModules,
    { file, imports },
  );
  return cameraFor(filesByPath, scope.records);
};

// --- Budgets, exports, hooks and failure normalization ---

export const assertSoundWorkspaceBudget = (
  path: string,
  sources: number,
  total: {
    readonly outputFrames: number;
    readonly eventFrames: number;
    readonly weightedFrames: number;
  },
): void => {
  if (
    sources > 64 ||
    total.outputFrames > 23040000 ||
    total.eventFrames > 48000000 ||
    total.weightedFrames > 384000000
  ) {
    throw new SourceFailureError([
      {
        code: 'sound.budget',
        file: path,
        message: `sound workspace budget exceeded: sources=${sources}/64, rawFrames=${total.outputFrames}/23040000, eventFrames=${total.eventFrames}/48000000, weightedFrames=${total.weightedFrames}/384000000`,
      },
    ]);
  }
};

const checkPackSounds = (
  pack: NonNullable<DirectoryWorkspace['packs']>[number],
  exportsByName: ReadonlyMap<string, DirectoryWorkspace['exports'][number]>,
  soundsOf: (entry: WorkspaceEntrySelector) => readonly { readonly variant: string }[] | undefined,
): void => {
  if (pack.format !== 'minecraft_java') return;
  for (const sound of pack.sounds) {
    const available = soundsOf(exportsByName.get(sound.source)!.entry);
    if (!available) throw new Error('Pack sound source kind mismatch: ' + sound.source);
    const set = new Set(available.map((s) => s.variant));
    if (sound.variants !== 'all' && sound.variants.some((v) => !set.has(v.id))) {
      throw new Error('Unknown sound variant in pack: ' + pack.name + '/' + sound.id);
    }
  }
};

export const directoryCompilationExportsCheck = (
  config: DirectoryWorkspace,
  productsByEntry: ReadonlyMap<
    string,
    { readonly kind: 'sprite' | 'model' | 'sound' | 'structure' | 'vfx' | 'world' }
  >,
  soundsOf: (entry: WorkspaceEntrySelector) => readonly { readonly variant: string }[] | undefined,
): void => {
  for (const target of config.exports) {
    const p = productsByEntry.get(entryKey(target.entry));
    if (!p) throw new Error('Missing compiled product for export "' + target.name + '".');
    if (!supportsDeliveryFormat(p.kind, target.format)) {
      throw new Error('Export format does not match entry kind: ' + target.name);
    }
  }
  const exportsByName = new Map(config.exports.map((target) => [target.name, target]));
  for (const pack of config.packs ?? []) checkPackSounds(pack, exportsByName, soundsOf);
};

export const hookSourceFailure = (d: HookDiagnostic): SourceFailure => {
  const location = sourceLocation(d.file, d.span);
  return {
    ...diagnosticDetails(d),
    code: d.code,
    file: d.file,
    message: d.message,
    ...(d.hint !== undefined ? { hint: d.hint } : {}),
    ...(location ? { location } : {}),
  };
};

export const resolveDirectoryHooks = (
  entryPath: string,
  filesByPath: FilesByPath,
  nonModelPaths?: Set<string>,
  context?: HookTransformContext,
  moduleAliases?: ReadonlyMap<string, string>,
): { readonly hooks?: HooksDocument; readonly failure?: DirectoryFailure } => {
  const res = compileHooksForWorkspaceFile(entryPath, filesByPath, context, moduleAliases);
  for (const p of res.referencedPaths) nonModelPaths?.add(p);
  if (!res.ok) {
    return { failure: { ok: false, diagnostics: res.diagnostics.map(hookSourceFailure) } };
  }
  return { hooks: hasHooksContent(res.document) ? res.document : undefined };
};

export const compileFailure = (error: unknown): DirectoryFailure => {
  const carried = sourceFailures(error);
  if (carried) return { ok: false, diagnostics: carried };
  const hint =
    error instanceof Error && 'hint' in error && typeof error.hint === 'string'
      ? error.hint
      : undefined;
  return {
    ok: false,
    diagnostics: [
      {
        code: 'workspace.compile',
        file: '.ashfoxworkspace',
        message: error instanceof Error ? error.message : String(error),
        ...(hint !== undefined ? { hint } : {}),
      },
    ],
  };
};

/** The one source-hash and build-key authority for directory workspaces. */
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
  cache: DirectoryWorkspaceCache | undefined,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
) => {
  const config = readDirectoryWorkspace(configuration);
  const effectiveSettings = resolveSettings(config.settings, settings);
  const filesByPath = declaredFiles(config, files, virtualLibraries);
  const effectiveFiles = [...filesByPath.values()];
  const entries: readonly DirectoryEntry[] = workspaceEntryDeclarations(config);
  if (!entries.length) throw new Error('Workspace must declare an entry');
  validateCanonicalLayout(
    config,
    filesByPath,
    entries.map((e) => e.path),
    cache,
  );
  const modRes = checkWorkspaceModularity(effectiveFiles);
  const failure = modRes.ok
    ? null
    : {
        ok: false as const,
        diagnostics: modRes.diagnostics
          .filter((d) => d.severity === 'error')
          .map(hookSourceFailure),
      };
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
