import { sourceFailures, SourceFailureError, type SourceFailure } from '../source/failure';
import { resolveImportPath, isStdLibraryLogicalPath } from '../stdlib/resolve';
import type { DirectoryWorkspace } from './contract';
import type { DeclaredAssetKind } from './previewDecl';
/** Layout consumes discovery facts, without depending on the parser that needs its bucket rule. */
interface LayoutSource {
  readonly kind: DeclaredAssetKind | 'module';
  readonly imports: readonly string[];
}

/**
 * Single authority for the canonical multi-asset workspace layout. The compiler
 * enforces it with diagnostics; the asset-build planner uses the same rules to
 * decide whether a workspace may take the planned (parallel, cached) path.
 */
const CANONICAL_ENTRY_BUCKETS: Readonly<Record<DeclaredAssetKind, string>> = Object.freeze({
  model: 'assets/models/',
  sprite: 'assets/sprites/',
  sound: 'assets/sounds/',
  structure: 'assets/structures/',
  vfx: 'assets/vfx/',
  world: 'assets/worlds/',
});

const MODULE_PREFIX = 'assets/module/';

const CANONICAL_PREFIXES: readonly string[] = Object.freeze([
  ...Object.values(CANONICAL_ENTRY_BUCKETS),
  MODULE_PREFIX,
]);

const CANONICAL_ROOT_LABEL = `assets/{${CANONICAL_PREFIXES.map((prefix) =>
  prefix.slice('assets/'.length, -1),
).join(',')}}/`;

export interface CanonicalLayoutViolation {
  readonly code:
    'layout.root' | 'layout.module-only' | 'layout.kind-mismatch' | 'layout.shared-in-module';
  readonly path: string;
  readonly message: string;
}

const violation = (
  code: CanonicalLayoutViolation['code'],
  path: string,
  message: string,
): CanonicalLayoutViolation => ({ code, path, message });

/** A source file outside every canonical bucket (std library modules excepted). */
export const sourceRootViolation = (filePath: string): CanonicalLayoutViolation | null =>
  isStdLibraryLogicalPath(filePath) || CANONICAL_PREFIXES.some((p) => filePath.startsWith(p))
    ? null
    : violation('layout.root', filePath, `Source files must live under ${CANONICAL_ROOT_LABEL}`);

/** A non-module unit inside assets/module/ or the std library. */
export const moduleOnlyViolation = (
  filePath: string,
  kind: DeclaredAssetKind | 'module',
): CanonicalLayoutViolation | null =>
  (filePath.startsWith(MODULE_PREFIX) || isStdLibraryLogicalPath(filePath)) && kind !== 'module'
    ? violation(
        'layout.module-only',
        filePath,
        `Only module units are allowed under ${MODULE_PREFIX} or library/std/`,
      )
    : null;

/** An entry outside the bucket of its declared asset kind. */
export const entryBucketViolation = (
  entryPath: string,
  kind: DeclaredAssetKind,
): CanonicalLayoutViolation | null => {
  const bucket = CANONICAL_ENTRY_BUCKETS[kind];
  return entryPath.startsWith(bucket)
    ? null
    : violation('layout.kind-mismatch', entryPath, `${kind} entry must live under ${bucket}`);
};

/** A module shared by two or more entries that is not under assets/module/ or the std library. */
export const sharedModuleViolation = (
  modulePath: string,
  ownerCount: number,
): CanonicalLayoutViolation | null =>
  ownerCount < 2 || modulePath.startsWith(MODULE_PREFIX) || isStdLibraryLogicalPath(modulePath)
    ? null
    : violation(
        'layout.shared-in-module',
        modulePath,
        `Shared module imported by ${ownerCount} entries must live under ${MODULE_PREFIX}`,
      );

const recordEntryModuleImport = (
  entryPath: string,
  target: string | null,
  seen: Set<string>,
  queue: string[],
  metaByPath: ReadonlyMap<string, LayoutSource>,
  importersByModule: Map<string, Set<string>>,
): void => {
  if (!target || seen.has(target)) return;
  seen.add(target);
  const targetMeta = metaByPath.get(target);
  if (!targetMeta) return;
  if (targetMeta.kind === 'module') {
    const owners = importersByModule.get(target) ?? new Set<string>();
    owners.add(entryPath);
    importersByModule.set(target, owners);
  }
  queue.push(target);
};

const collectEntryModuleImporters = (
  entryPath: string,
  metaByPath: ReadonlyMap<string, LayoutSource>,
  importersByModule: Map<string, Set<string>>,
): void => {
  const queue = [entryPath];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const meta = metaByPath.get(cur);
    if (!meta || meta.kind === 'world') continue;
    for (const spec of meta.imports) {
      recordEntryModuleImport(
        entryPath,
        resolveImportPath(cur, spec),
        seen,
        queue,
        metaByPath,
        importersByModule,
      );
    }
  }
};

// Check the path before inspecting its source, then reject misplaced units before
// advancing to the next file. The planner already has the metadata the compiler parses.
export const validateLayoutFiles = <T>(
  files: ReadonlyMap<string, T>,
  inspect: (file: T, path: string) => LayoutSource,
): CanonicalLayoutViolation | null => {
  const errors: SourceFailure[] = [];
  for (const [path, file] of files) {
    const rootViolation = sourceRootViolation(path);
    if (rootViolation) return rootViolation;
    let meta;
    try {
      meta = inspect(file, path);
    } catch (error) {
      const failures = sourceFailures(error);
      if (!failures) throw error;
      errors.push(...failures);
      continue;
    }
    const modViolation = moduleOnlyViolation(path, meta.kind);
    if (modViolation) return modViolation;
  }
  if (errors.length) throw new SourceFailureError(errors);
  return null;
};

/** Validates canonical boilerplate layout rules across all inspected files and entry paths. */
export const validateWorkspaceLayout = (
  config: DirectoryWorkspace,
  metaByPath: ReadonlyMap<string, LayoutSource>,
  entryPaths: readonly string[],
): CanonicalLayoutViolation | null => {
  if (config.name === 'standalone') return null;
  return (
    validateLayoutFiles(metaByPath, (meta) => meta) ?? validateLayoutGraph(metaByPath, entryPaths)
  );
};

export const validateLayoutGraph = (
  metaByPath: ReadonlyMap<string, LayoutSource>,
  entryPaths: readonly string[],
): CanonicalLayoutViolation | null => {
  const importersByModule = new Map<string, Set<string>>();
  for (const entryPath of new Set(entryPaths)) {
    const meta = metaByPath.get(entryPath);
    if (!meta || meta.kind === 'module') continue;
    const bucketViolation = entryBucketViolation(entryPath, meta.kind);
    if (bucketViolation) return bucketViolation;
    collectEntryModuleImporters(entryPath, metaByPath, importersByModule);
  }
  for (const [modPath, owners] of importersByModule) {
    const sharedViolation = sharedModuleViolation(modPath, owners.size);
    if (sharedViolation) return sharedViolation;
  }
  return null;
};
