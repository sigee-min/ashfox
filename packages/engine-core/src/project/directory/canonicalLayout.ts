import { isLibraryLogicalPath, isLibraryAssetPath } from '../stdlib/resolve';
import { sourceFailures, SourceFailureError, type SourceFailure } from '../source/failure';
import type { DeclaredAssetKind } from './previewDecl';
/** Layout consumes discovery facts, without depending on the parser that needs its bucket rule. */
export interface LayoutSource {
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

/** A source file outside every canonical bucket (library modules excepted). */
const sourceRootViolation = (filePath: string): CanonicalLayoutViolation | null =>
  isLibraryLogicalPath(filePath) || CANONICAL_PREFIXES.some((p) => filePath.startsWith(p))
    ? null
    : violation('layout.root', filePath, `Source files must live under ${CANONICAL_ROOT_LABEL}`);

const LIBRARY_ASSET_KINDS: readonly DeclaredAssetKind[] = ['model', 'structure', 'sound'];

const acceptsLibraryAsset = (path: string, kind: DeclaredAssetKind) =>
  LIBRARY_ASSET_KINDS.includes(kind) && isLibraryAssetPath(path);

/** A non-module unit inside assets/module/ or a library. */
const moduleOnlyViolation = (
  filePath: string,
  kind: DeclaredAssetKind | 'module',
): CanonicalLayoutViolation | null =>
  (filePath.startsWith(MODULE_PREFIX) || isLibraryLogicalPath(filePath)) &&
  kind !== 'module' &&
  !acceptsLibraryAsset(filePath, kind)
    ? violation(
        'layout.module-only',
        filePath,
        `Only modules are allowed under ${MODULE_PREFIX} or library/ except in library asset folders, which also accept ${LIBRARY_ASSET_KINDS.join(', ')} units.`,
      )
    : null;

/** An entry outside the bucket of its declared asset kind. */
export const entryBucketViolation = (
  entryPath: string,
  kind: DeclaredAssetKind,
): CanonicalLayoutViolation | null => {
  const bucket = CANONICAL_ENTRY_BUCKETS[kind];
  return entryPath.startsWith(bucket) || acceptsLibraryAsset(entryPath, kind)
    ? null
    : violation('layout.kind-mismatch', entryPath, `${kind} entry must live under ${bucket}`);
};

/** A module shared by two or more entries that is not under assets/module/ or a library. */
export const sharedModuleViolation = (
  modulePath: string,
  ownerCount: number,
): CanonicalLayoutViolation | null =>
  ownerCount < 2 || modulePath.startsWith(MODULE_PREFIX) || isLibraryLogicalPath(modulePath)
    ? null
    : violation(
        'layout.shared-in-module',
        modulePath,
        `Shared module imported by ${ownerCount} entries must live under ${MODULE_PREFIX}`,
      );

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
