import { compareText } from '@ashfox/internal-contracts';
import { lexProgramSource, type ProgramToken } from '../program/syntax/lex';
import { ASHFOX_PACKAGE_FORMAT, ASHFOX_PACKAGE_VERSION } from '../workspace/contract';
import type { VirtualLibraryDescriptor, VirtualModuleDescription } from './contract';
import { parseModuleHeader, projectModuleDescription, projectSourceImports } from './projection';

const STD_LIBRARY_PREFIX = 'std/';

/** Std camera presets consumed by every camera-bearing asset. */
export const CAMERA_STD_MODULE = 'std/core/camera/presets';
/** Std look presets module every `world` depends on implicitly (its look resolves there). */
export const WORLD_LOOK_STD_MODULE = 'std/core/look/presets';
/** Std ambient VFX presets & auto-attach rules module every `world` depends on implicitly. */
export const WORLD_AMBIENT_STD_MODULE = 'std/core/vfx/ambient';
/** Std water presets & kind×biome derivation rules module every `world` depends on implicitly. */
export const WORLD_WATER_STD_MODULE = 'std/core/water/presets';
/** Std world ambience presets & auto-attach rules module every `world` depends on implicitly. */
export const WORLD_AMBIENCE_STD_MODULE = 'std/core/ambience/presets';
/** Canonical list of std modules every `world` depends on implicitly. */
export const WORLD_IMPLICIT_STD_MODULES: readonly string[] = Object.freeze([
  WORLD_LOOK_STD_MODULE,
  WORLD_AMBIENT_STD_MODULE,
  CAMERA_STD_MODULE,
  WORLD_WATER_STD_MODULE,
  WORLD_AMBIENCE_STD_MODULE,
]);
const CAMERA_AND_LOOK_STD_MODULES = Object.freeze([CAMERA_STD_MODULE, WORLD_LOOK_STD_MODULE]);
const IMPLICIT_STD_MODULES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  world: WORLD_IMPLICIT_STD_MODULES,
  model: CAMERA_AND_LOOK_STD_MODULES,
  structure: CAMERA_AND_LOOK_STD_MODULES,
});
export const implicitStdModules = (kind: string): readonly string[] =>
  Object.hasOwn(IMPLICIT_STD_MODULES, kind) ? IMPLICIT_STD_MODULES[kind]! : [];
const STD_LOGICAL_ROOT = 'library/std/';

const VIRTUAL_SPECIFIER_RE = /^std\/[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*){1,3}$/;
const STD_PATH_PREFIX = 'library/std/';
const ASHFOX_EXT = '.ashfox';

type VirtualFileLookup =
  | ReadonlyMap<string, unknown>
  | ReadonlySet<string>
  | Readonly<{ readonly has: (key: string) => boolean }>;

/** Returns true when `spec` is a canonical virtual `std/<domain>/<category>/<module>` specifier. */
export const isVirtualLibrarySpecifier = (spec: string): boolean => VIRTUAL_SPECIFIER_RE.test(spec);

/** Maps `"std/model/rig/biped"` to `"library/std/model/rig/biped.ashfox"`. */
export const virtualLibraryLogicalPath = (spec: string): string => {
  if (!isVirtualLibrarySpecifier(spec)) {
    throw new Error(`Invalid virtual library specifier: ${spec}`);
  }
  return `library/${spec}${ASHFOX_EXT}`;
};

/** Maps `"library/std/model/rig/biped.ashfox"` back to `"std/model/rig/biped"`, or null. */
export const virtualLibrarySpecifierFromPath = (logicalPath: string): string | null => {
  if (!logicalPath.startsWith(STD_PATH_PREFIX) || !logicalPath.endsWith(ASHFOX_EXT)) {
    return null;
  }
  const spec = logicalPath.slice('library/'.length, -ASHFOX_EXT.length);
  return isVirtualLibrarySpecifier(spec) ? spec : null;
};

/** Returns true when `logicalPath` points to a canonical `library/std/**` module path. */
export const isStdLibraryLogicalPath = (logicalPath: string): boolean =>
  virtualLibrarySpecifierFromPath(logicalPath) !== null;

const resolveRelativePath = (ownerPath: string, specifier: string): string | null => {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  if (!specifier.endsWith(ASHFOX_EXT) || /[\\\x00-\x1f]/u.test(specifier)) return null;
  const parts = ownerPath.split('/').slice(0, -1);
  for (const segment of specifier.split('/')) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else if (!segment) {
      return null;
    } else {
      parts.push(segment);
    }
  }
  return parts.length > 0 ? parts.join('/') : null;
};

/** Resolves either a virtual `"std/..."` import or a relative `./` / `../` `.ashfox` import path. */
export const resolveImportPath = (ownerPath: string, specifier: string): string | null =>
  isVirtualLibrarySpecifier(specifier)
    ? virtualLibraryLogicalPath(specifier)
    : resolveRelativePath(ownerPath, specifier);

/** Resolves an import specifier against `files` (local `library/std/...` overrides virtual entries). */
export const resolveSourceImport = (
  ownerPath: string,
  specifier: string,
  files?: VirtualFileLookup,
): string | null => {
  const resolved = resolveImportPath(ownerPath, specifier);
  if (resolved === null) return null;
  if (files !== undefined && !files.has(resolved)) return null;
  return resolved;
};

const normalizeStdSpecifier = (specifierOrId: string): string => {
  const trimmed = specifierOrId.trim().replace(/^\/+|\/+$/gu, '');
  const withPrefix = trimmed.startsWith(STD_LIBRARY_PREFIX)
    ? trimmed
    : `${STD_LIBRARY_PREFIX}${trimmed}`;
  if (!isVirtualLibrarySpecifier(withPrefix)) {
    throw new Error(`Invalid virtual library specifier: ${specifierOrId}`);
  }
  return withPrefix;
};

const lexSourceTokens = (source: string): readonly ProgramToken[] =>
  lexProgramSource(source).tokens.filter((t) => t.kind !== 'eof');

const moduleDescriptor = (spec: string, readUnitId: () => string): VirtualLibraryDescriptor => {
  const id = spec.slice(STD_LIBRARY_PREFIX.length);
  const segments = id.split('/');
  return Object.freeze({
    specifier: spec,
    id,
    logicalPath: virtualLibraryLogicalPath(spec),
    domain: segments[0]!,
    category: segments[1]!,
    module: segments.slice(2).join('/'),
    get unitId() {
      return readUnitId();
    },
  });
};

/** One source version owns lexing, header metadata and the full description. */
class ModuleAnalysis {
  readonly descriptor: VirtualLibraryDescriptor;
  private tokenProjection?: readonly ProgramToken[];
  private headerProjection?: ReturnType<typeof parseModuleHeader>;
  private descriptionProjection?: VirtualModuleDescription;

  constructor(
    readonly specifier: string,
    readonly source: string,
  ) {
    this.descriptor = moduleDescriptor(specifier, () => this.header.unitId);
  }

  get tokens(): readonly ProgramToken[] {
    return (this.tokenProjection ??= Object.freeze(lexSourceTokens(this.source)));
  }

  private get header(): ReturnType<typeof parseModuleHeader> {
    return (this.headerProjection ??= parseModuleHeader(this.tokens));
  }

  get description(): VirtualModuleDescription {
    return (this.descriptionProjection ??= projectModuleDescription(
      this.descriptor,
      this.source,
      this.tokens,
      this.header,
    ));
  }
}

// Bound retained source and token projections even for callers supplying arbitrary libraries.
const MAX_ANALYSIS_ENTRIES = 1024;
const MAX_ANALYSIS_CODE_UNITS = 1024 * 1024;
const analysisCache = new Map<string, ModuleAnalysis>();
let cachedCodeUnits = 0;

const analysisSize = (analysis: ModuleAnalysis): number =>
  analysis.specifier.length + analysis.source.length;

const evictAnalysis = (specifier: string): void => {
  const cached = analysisCache.get(specifier);
  if (!cached) return;
  cachedCodeUnits -= analysisSize(cached);
  analysisCache.delete(specifier);
};

const rememberAnalysis = (analysis: ModuleAnalysis): void => {
  const size = analysisSize(analysis);
  if (size > MAX_ANALYSIS_CODE_UNITS) return;
  while (
    analysisCache.size >= MAX_ANALYSIS_ENTRIES ||
    cachedCodeUnits + size > MAX_ANALYSIS_CODE_UNITS
  ) {
    const oldest = analysisCache.keys().next().value;
    if (oldest === undefined) break;
    evictAnalysis(oldest);
  }
  analysisCache.set(analysis.specifier, analysis);
  cachedCodeUnits += size;
};

/** Shared analysis for the library descriptor, description and search index projections. */
const analyzeVirtualModule = (specifierOrId: string, source: string): ModuleAnalysis => {
  const spec = normalizeStdSpecifier(specifierOrId);
  const cached = analysisCache.get(spec);
  if (cached?.source === source) return cached;
  evictAnalysis(spec);
  const analysis = new ModuleAnalysis(spec, source);
  rememberAnalysis(analysis);
  return analysis;
};

/** Extracts module path, domain, category, imports, exported symbols, and params from source. */
export const describeVirtualModule = (
  specifierOrId: string,
  source: string,
): VirtualModuleDescription => analyzeVirtualModule(specifierOrId, source).description;

/** Enumerates canonical modules in specifier order without inspecting source. */
export const listVirtualModuleAnalyses = (
  virtualLibraries: ReadonlyMap<string, string>,
  prefix?: string,
): readonly ModuleAnalysis[] => {
  const normalized = prefix
    ?.trim()
    .replace(/^\/+|\/+$/gu, '')
    .replace(/^std\/?/u, '');
  const base = normalized ? `${STD_LIBRARY_PREFIX}${normalized}` : undefined;
  return [...virtualLibraries.entries()]
    .filter(
      ([spec]) =>
        isVirtualLibrarySpecifier(spec) && (!base || spec === base || spec.startsWith(`${base}/`)),
    )
    .sort(([a], [b]) => compareText(a, b))
    .map(([spec, source]) => analyzeVirtualModule(spec, source));
};

/** Returns sorted descriptors for every valid virtual `std/...` entry in `virtualLibraries`. */
export const listVirtualLibraries = (
  virtualLibraries: ReadonlyMap<string, string>,
): readonly VirtualLibraryDescriptor[] => filterVirtualLibraries(virtualLibraries);

/** Filters virtual library descriptors by optional domain/category/module prefix (with or without `std/`). */
export const filterVirtualLibraries = (
  virtualLibraries: ReadonlyMap<string, string>,
  prefix?: string,
): readonly VirtualLibraryDescriptor[] =>
  Object.freeze(listVirtualModuleAnalyses(virtualLibraries, prefix).map((item) => item.descriptor));

/**
 * Extracts top-level `import "<specifier>" as <alias>;` paths using the shared program lexer,
 * plus the canonical implicit std dependencies of camera-bearing units.
 */
export const extractSourceImports = (source: string): readonly string[] =>
  projectSourceImports(lexSourceTokens(source), implicitStdModules);

const enqueueVirtualDeps = <T extends { readonly path: string; readonly source: string }>(
  current: T,
  available: ReadonlyMap<string, string>,
  present: Set<string>,
  makeFile: (path: string, source: string) => T,
  added: T[],
  queue: T[],
): void => {
  for (const spec of extractSourceImports(current.source)) {
    const target = resolveSourceImport(current.path, spec, available);
    if (!target || !isStdLibraryLogicalPath(target) || present.has(target)) continue;
    const source = available.get(target);
    if (source === undefined) continue;
    present.add(target);
    const created = makeFile(target, source);
    added.push(created);
    queue.push(created);
  }
};

/** Injects transitively referenced virtual `std/*` files, letting local `library/std/` override. */
export const mergeVirtualLibraryFiles = <
  T extends { readonly path: string; readonly source: string },
>(
  files: readonly T[],
  virtualLibraries: ReadonlyMap<string, string> | undefined,
  makeFile: (path: string, source: string) => T,
): readonly T[] => {
  if (!virtualLibraries || virtualLibraries.size === 0) return files;
  const available = new Map<string, string>();
  for (const [spec, source] of virtualLibraries) {
    if (isVirtualLibrarySpecifier(spec)) available.set(virtualLibraryLogicalPath(spec), source);
  }
  for (const file of files) available.set(file.path, file.source);
  const present = new Set(files.map((f) => f.path));
  const queue = [...files];
  const added: T[] = [];
  while (queue.length > 0) {
    enqueueVirtualDeps(queue.pop()!, available, present, makeFile, added, queue);
  }
  return added.length > 0 ? [...files, ...added] : files;
};

/** Builds a synthetic `"std"` workspace package entry for any `library/std/**` logical paths. */
export const buildStdPackageEntry = (logicalPaths: Iterable<string>) => {
  const seen = new Set<string>();
  const modules: Array<{ readonly subpath: string; readonly path: string }> = [];
  for (const filePath of logicalPaths) {
    if (!isStdLibraryLogicalPath(filePath) || seen.has(filePath)) continue;
    seen.add(filePath);
    modules.push({
      subpath: `./${filePath.slice(STD_LOGICAL_ROOT.length, -ASHFOX_EXT.length)}`,
      path: filePath.slice(STD_LOGICAL_ROOT.length),
    });
  }
  if (modules.length === 0) return null;
  modules.sort((a, b) => compareText(a.subpath, b.subpath));
  return {
    name: 'std' as const,
    root: 'library/std' as const,
    manifest: {
      format: ASHFOX_PACKAGE_FORMAT,
      version: ASHFOX_PACKAGE_VERSION,
      dependencies: [] as const,
      entries: [] as const,
      modules,
    },
  };
};
