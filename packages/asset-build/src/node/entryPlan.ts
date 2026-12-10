import { AUDIO_POLICY, SoundError } from '@ashfox/audio-core';
import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  SPRITE_POLICY,
  assertSoundWorkspaceBudget,
  canonicalJsonString,
  checkWorkspaceModularity,
  collectEntryClosure,
  elaborateModelVariants,
  readDirectoryWorkspace,
  validateWorkspaceLayout,
  type DirectoryFile,
  type DirectoryWorkspace,
  type ElaboratedVariantSource,
  type ModelDamageStateMeta,
  type WorkspaceEntrySelector,
} from '@ashfox/engine-core';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type Snapshot } from '../bundle/contract';
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import { readCacheJson, writeCacheJson, type DiskCacheContext } from './diskCache';
import { checkModularityIncremental } from './modCache';
import {
  buildSubConfigJson,
  entrySelectorKey,
  joinPackagePath,
  loadSourceMetadata,
  validateDeclaredSnapshotFiles,
  type AssetEntryKind,
  type NativeSourceMetadata,
} from './planLayout';
import { prepareNodeSound, type PreparedNodeSound } from './soundPlan';
import { resolveStdLibraryFiles } from './stdlib';

export interface PlannedEntry {
  readonly kind: AssetEntryKind;
  readonly entry: WorkspaceEntrySelector;
  readonly sourcePath: string;
  readonly closurePaths: readonly string[];
  readonly files: readonly DirectoryFile[];
  readonly subConfigJson: string;
  readonly closureHash: string;
  readonly preparedSound?: PreparedNodeSound;
  readonly damageState?: ModelDamageStateMeta;
}

export interface WorkspaceExecutionPlan {
  readonly ok: true;
  readonly config: DirectoryWorkspace;
  readonly files: readonly DirectoryFile[];
  readonly sourceHash: string;
  readonly buildKey: string;
  readonly entries: readonly PlannedEntry[];
  readonly fileHashByPath: ReadonlyMap<string, string>;
}

const EXPORT_FORMATS_BY_KIND: Readonly<Record<AssetEntryKind, readonly string[]>> = {
  sprite: ['png'],
  model: ['glb', 'java_block', 'geckolib5', 'bedrock'],
  sound: ['wav'],
  structure: ['java_structure', 'glb'],
  vfx: ['glb'],
  world: ['glb'],
};

const prepareEntrySound = (
  entryPath: string,
  entryName: string,
  closureHash: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  cache: DiskCacheContext,
): PreparedNodeSound => {
  const key = `sound-prep-${closureHash}-${cache.fingerprint}`;
  const cached = readCacheJson<PreparedNodeSound>(cache, key);
  if (cached) return cached;
  try {
    const prepared = prepareNodeSound(filesByPath, entryPath, entryName);
    writeCacheJson(cache, key, prepared);
    return prepared;
  } catch (error) {
    if (error instanceof SoundError) {
      throw failureFromDiagnostics([
        {
          code: 'sound.invalid',
          file: entryPath,
          message: error.message,
          ...(error.hint !== undefined ? { hint: error.hint } : {}),
        },
      ]);
    }
    throw error;
  }
};

const assertValidPackSoundBinding = (
  packName: string,
  sound: Extract<
    NonNullable<DirectoryWorkspace['packs']>[number],
    { readonly format: 'minecraft_java' }
  >['sounds'][number],
  exportsByName: ReadonlyMap<string, DirectoryWorkspace['exports'][number]>,
  byEntry: ReadonlyMap<string, PlannedEntry>,
): void => {
  const target = exportsByName.get(sound.source);
  const entry = target ? byEntry.get(entrySelectorKey(target.entry)) : undefined;
  if (!entry || entry.kind !== 'sound' || !entry.preparedSound) {
    throw new BuildFailure('pack.source', `Pack sound source kind mismatch: ${sound.source}`);
  }
  const rawVariants = entry.preparedSound.resolvedRecipe.variants;
  const available = new Set(
    Array.isArray(rawVariants) ? rawVariants.map((v) => String((v as { id?: unknown }).id)) : [],
  );
  if (sound.variants !== 'all' && sound.variants.some((v) => !available.has(v.id))) {
    throw new BuildFailure(
      'pack.variant',
      `Unknown sound variant in pack: ${packName}/${sound.id}`,
    );
  }
};

const assertPlanExportsAndPacks = (
  config: DirectoryWorkspace,
  byEntry: ReadonlyMap<string, PlannedEntry>,
): void => {
  for (const target of config.exports) {
    const entry = byEntry.get(entrySelectorKey(target.entry));
    if (!entry) {
      throw new BuildFailure(
        'export.entry',
        `Missing compiled product for export "${target.name}".`,
      );
    }
    if (!EXPORT_FORMATS_BY_KIND[entry.kind].includes(target.format)) {
      throw new BuildFailure(
        'export.format',
        `Export format does not match entry kind: ${target.name}`,
      );
    }
  }
  const exportsByName = new Map(config.exports.map((t) => [t.name, t]));
  for (const pack of config.packs ?? []) {
    if (pack.format !== 'minecraft_java') continue;
    for (const sound of pack.sounds) {
      assertValidPackSoundBinding(pack.name, sound, exportsByName, byEntry);
    }
  }
};

interface SoundBudgetState {
  sources: number;
  readonly totals: { outputFrames: number; eventFrames: number; weightedFrames: number };
}

const resolvePlannedEntry = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  fileHashByPath: ReadonlyMap<string, string>,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  cache: DiskCacheContext,
  soundBudget: SoundBudgetState,
): PlannedEntry => {
  const meta = metaByPath.get(item.path);
  if (!meta || meta.kind === 'module') {
    const message = `Entry "${item.path}" must declare a compiled asset`;
    throw new BuildFailure('source.entry', message, 1, [
      { severity: 'error', code: 'source.entry', file: item.path, message },
    ]);
  }
  const closurePaths = collectEntryClosure(item.path, meta.kind, config.packages, metaByPath);
  if (!closurePaths) {
    const message = `Unresolved import in entry "${item.path}"`;
    throw new BuildFailure('source.import', message, 1, [
      { severity: 'error', code: 'source.import', file: item.path, message },
    ]);
  }
  const subConfigJson = buildSubConfigJson(config, item.entry, item.path, new Set(closurePaths));
  const files = closurePaths.map((p) => filesByPath.get(p)!);
  const fileHashes = closurePaths.map((p) => fileHashByPath.get(p)!);
  const closureHash = digest(json({ entry: item.entry, subConfigJson, fileHashes }));
  let preparedSound: PreparedNodeSound | undefined;
  if (meta.kind === 'sound') {
    preparedSound = prepareEntrySound(
      item.path,
      item.entry.entryName,
      closureHash,
      filesByPath,
      cache,
    );
    soundBudget.sources += 1;
    soundBudget.totals.outputFrames += preparedSound.budget.outputFrames;
    soundBudget.totals.eventFrames += preparedSound.budget.eventFrames;
    soundBudget.totals.weightedFrames += preparedSound.budget.weightedFrames;
    assertSoundWorkspaceBudget(item.path, soundBudget.sources, soundBudget.totals);
  }
  return {
    kind: meta.kind,
    entry: item.entry,
    sourcePath: item.path,
    closurePaths,
    files,
    subConfigJson,
    closureHash,
    preparedSound,
  };
};

const variantPaths = (
  pkgRoot: string,
  fullPath: string,
  modelId: string,
): readonly [string, string] => {
  const rel =
    pkgRoot && fullPath.startsWith(`${pkgRoot}/`) ? fullPath.slice(pkgRoot.length + 1) : fullPath;
  const slash = rel.lastIndexOf('/');
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
  const variantRel = `${dir}__variant_${modelId}.ashfox`;
  return [variantRel, joinPackagePath(pkgRoot, variantRel)];
};

const buildVariantPlannedEntry = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  closurePaths: readonly string[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  fileHashByPath: ReadonlyMap<string, string>,
  variant: ElaboratedVariantSource,
): PlannedEntry => {
  const pkg = config.packages.find((p) => p.name === item.entry.packageName)!;
  const [variantRel, variantFull] = variantPaths(pkg.root, item.path, variant.modelId);
  const selector = { packageName: pkg.name, entryName: variant.modelId };
  const vConfig: DirectoryWorkspace = {
    ...config,
    packages: config.packages.map((p) =>
      p.name === pkg.name
        ? {
            ...p,
            manifest: {
              ...p.manifest,
              entries: [
                ...p.manifest.entries.filter((e) => e.name !== item.entry.entryName),
                { name: variant.modelId, path: variantRel },
              ],
            },
          }
        : p,
    ),
  };
  const nextClosure = closurePaths.map((p) => (p === item.path ? variantFull : p));
  const files = nextClosure.map((p) =>
    p === variantFull ? { path: variantFull, source: variant.source } : filesByPath.get(p)!,
  );
  const fileHashes = nextClosure.map((p) =>
    p === variantFull ? digest(variant.source) : fileHashByPath.get(p)!,
  );
  const subConfigJson = buildSubConfigJson(vConfig, selector, variantFull, new Set(nextClosure));
  return {
    kind: 'model',
    entry: selector,
    sourcePath: item.path,
    closurePaths,
    files,
    subConfigJson,
    closureHash: digest(
      json({
        entry: selector,
        subConfigJson,
        fileHashes,
        ...(variant.damageState ? { damageState: variant.damageState } : {}),
      }),
    ),
    ...(variant.damageState ? { damageState: variant.damageState } : {}),
  };
};

const resolvePlannedEntriesForItem = (
  config: DirectoryWorkspace,
  item: { readonly entry: WorkspaceEntrySelector; readonly path: string },
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  fileHashByPath: ReadonlyMap<string, string>,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  cache: DiskCacheContext,
  soundBudget: SoundBudgetState,
): readonly PlannedEntry[] => {
  const base = resolvePlannedEntry(
    config,
    item,
    filesByPath,
    fileHashByPath,
    metaByPath,
    cache,
    soundBudget,
  );
  if (base.kind !== 'model') return [base];
  const src = filesByPath.get(item.path)?.source;
  if (!src || !/\bvariant\b/.test(src)) return [base];
  const variants = elaborateModelVariants(src, item.path);
  if (variants.length === 0) return [base];
  return variants.map((v) =>
    buildVariantPlannedEntry(config, item, base.closurePaths, filesByPath, fileHashByPath, v),
  );
};

const resolveAllPlannedEntries = (
  config: DirectoryWorkspace,
  rawEntries: readonly { readonly entry: WorkspaceEntrySelector; readonly path: string }[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  fileHashByPath: ReadonlyMap<string, string>,
  metaByPath: ReadonlyMap<string, NativeSourceMetadata>,
  cache: DiskCacheContext,
): {
  readonly planned: readonly PlannedEntry[];
  readonly reachable: ReadonlySet<string>;
} => {
  const reachable = new Set<string>();
  const planned: PlannedEntry[] = [];
  const soundBudget: SoundBudgetState = {
    sources: 0,
    totals: { outputFrames: 0, eventFrames: 0, weightedFrames: 0 },
  };
  for (const item of rawEntries) {
    const entries = resolvePlannedEntriesForItem(
      config,
      item,
      filesByPath,
      fileHashByPath,
      metaByPath,
      cache,
      soundBudget,
    );
    for (const entry of entries) {
      for (const p of entry.closurePaths) reachable.add(p);
      planned.push(entry);
    }
  }
  return { planned, reachable };
};

const computeFilesDigest = (
  files: readonly DirectoryFile[],
  fileHashByPath: ReadonlyMap<string, string>,
): string =>
  digest(
    json(
      files
        .map((f) => [f.path, fileHashByPath.get(f.path)!] as const)
        .sort((a, b) => compareText(a[0], b[0])),
    ),
  );

const assertModularityCached = (
  files: readonly DirectoryFile[],
  fileHashByPath: ReadonlyMap<string, string>,
  filesDigest: string,
  cache: DiskCacheContext,
): void => {
  const key = `mod-${filesDigest}-${cache.fingerprint}`;
  if (readCacheJson<{ readonly ok: true }>(cache, key)?.ok) return;
  const ok = checkModularityIncremental(
    files,
    fileHashByPath,
    cache,
    () => checkWorkspaceModularity(files).ok,
  );
  if (!ok) {
    const result = checkWorkspaceModularity(files);
    const errors = result.diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => ({
        code: d.code,
        file: d.file,
        message: d.message,
        ...(d.hint !== undefined ? { hint: d.hint } : {}),
        location: { file: d.file, line: d.span.start.line, column: d.span.start.column },
      }));
    throw failureFromDiagnostics(errors);
  }
  writeCacheJson(cache, key, { ok: true });
};

const resolveBuildIdentityCached = (
  configuration: string,
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesDigest: string,
  cache: DiskCacheContext,
): { readonly sourceHash: string; readonly buildKey: string } => {
  const key = `buildid-${digest(configuration)}-${filesDigest}-${cache.fingerprint}`;
  const hit = readCacheJson<{ readonly sourceHash: string; readonly buildKey: string }>(cache, key);
  if (hit) return hit;
  const sourceHash = `sha256:${digest(
    canonicalJsonString({
      config,
      files: [...files].sort((a, b) => compareText(a.path, b.path)),
    }),
  )}`;
  const buildKey = `sha256:${digest(
    sourceHash +
      SPRITE_POLICY +
      AUDIO_POLICY +
      ASHFOX_WORKSPACE_COMPILER_FINGERPRINT +
      ':directory-v2',
  )}`;
  const identity = { sourceHash, buildKey };
  writeCacheJson(cache, key, identity);
  return identity;
};

const workspaceEntryDeclarations = (config: DirectoryWorkspace) =>
  config.packages.flatMap((p) =>
    p.manifest.entries.map((e) => ({
      entry: { packageName: p.name, entryName: e.name },
      path: joinPackagePath(p.root, e.path),
    })),
  );

export const planWorkspaceExecution = (
  snapshot: Snapshot,
  cache: DiskCacheContext,
): WorkspaceExecutionPlan => {
  const config = readDirectoryWorkspace(snapshot.configuration);
  const files = resolveStdLibraryFiles(snapshot.files, undefined, snapshot.root, cache);
  const filesByPath = validateDeclaredSnapshotFiles(config, files);
  const fileHashByPath = new Map(files.map((f) => [f.path, digest(f.source)]));
  const filesDigest = computeFilesDigest(files, fileHashByPath);
  assertModularityCached(files, fileHashByPath, filesDigest, cache);
  const rawEntries = workspaceEntryDeclarations(config);
  if (!rawEntries.length) {
    throw new BuildFailure('source.entry', 'Workspace must declare an entry', 1, [
      { severity: 'error', code: 'source.entry', message: 'Workspace must declare an entry' },
    ]);
  }
  const metaByPath = loadSourceMetadata(files, cache);
  const layoutDiagnostic = validateWorkspaceLayout(
    config,
    metaByPath,
    rawEntries.map((e) => e.path),
  );
  if (layoutDiagnostic) {
    throw failureFromDiagnostics([{ file: snapshot.input, ...layoutDiagnostic }]);
  }
  const resolved = resolveAllPlannedEntries(
    config,
    rawEntries,
    filesByPath,
    fileHashByPath,
    metaByPath,
    cache,
  );
  const unreachable = files.find((f) => !resolved.reachable.has(f.path));
  if (unreachable) {
    const message = `Workspace source "${unreachable.path}" is not reachable from any declared entry`;
    throw new BuildFailure('source.unused', message, 1, [
      { severity: 'error', code: 'source.unused', file: unreachable.path, message },
    ]);
  }
  const byEntry = new Map(resolved.planned.map((e) => [entrySelectorKey(e.entry), e]));
  assertPlanExportsAndPacks(config, byEntry);
  const { sourceHash, buildKey } = resolveBuildIdentityCached(
    snapshot.configuration,
    config,
    files,
    filesDigest,
    cache,
  );
  return {
    ok: true,
    config,
    files,
    sourceHash,
    buildKey,
    entries: resolved.planned,
    fileHashByPath,
  };
};
