import { compareText } from '@ashfox/internal-contracts';
import { lexProgramSource, type ProgramToken } from '../program/syntax/lex';
import { ASHFOX_PACKAGE_FORMAT, ASHFOX_PACKAGE_VERSION } from '../workspace/contract';
import type { VirtualLibraryDescriptor, VirtualModuleDescription } from './contract';
import { parseModuleHeader, projectModuleDescription, projectSourceImports } from './projection';

export const STD_INDEX = 'std/core/index';
const STD_LIBRARY_PREFIX = STD_INDEX.slice(0, STD_INDEX.indexOf('/') + 1);
const DEFAULT_IMPORTS = Object.freeze([STD_INDEX]);
/** The index namespaces each entry kind reads. A kind names namespaces, never resources. */
export const DEFAULT_NAMESPACES: ReadonlyMap<string, readonly string[]> = new Map([
  ['model', ['camera', 'look']],
  ['structure', ['camera', 'look', 'terrain_surfaces', 'structure_surfaces']],
  ['sound', ['sound']],
  ['vfx', ['vfx_textures']],
]);
/** World entries read every namespace; a kind with a row reads that row. */
export const implicitStdModules = (kind: string): readonly string[] =>
  kind === 'world' || DEFAULT_NAMESPACES.has(kind) ? DEFAULT_IMPORTS : [];
const STD_LOGICAL_ROOT = 'library/std/';

const VIRTUAL_SPECIFIER_RE = /^std\/[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*){1,4}$/;
const STD_PATH_PREFIX = 'library/std/';
const ASHFOX_EXT = '.ashfox';

type VirtualFileLookup =
  | ReadonlyMap<string, unknown>
  | ReadonlySet<string>
  | Readonly<{ readonly has: (key: string) => boolean }>;

/** Returns true when `spec` is a canonical virtual specifier with two to five segments after `std/`. */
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

export const isStdAssetPath = (path: string): boolean =>
  path.startsWith(STD_LOGICAL_ROOT + 'asset/') && isStdLibraryLogicalPath(path);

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

const normalizeStdSpecifier = (specifierOrKey: string): string => {
  const trimmed = specifierOrKey.trim().replace(/^\/+|\/+$/gu, '');
  const withPrefix = trimmed.startsWith(STD_LIBRARY_PREFIX)
    ? trimmed
    : `${STD_LIBRARY_PREFIX}${trimmed}`;
  if (!isVirtualLibrarySpecifier(withPrefix)) {
    throw new Error(`Invalid virtual library specifier: ${specifierOrKey}`);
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
const MAX_ANALYSIS_CODE_UNITS = 4 * 1024 * 1024;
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
const analyzeVirtualModule = (specifierOrKey: string, source: string): ModuleAnalysis => {
  const spec = normalizeStdSpecifier(specifierOrKey);
  const cached = analysisCache.get(spec);
  if (cached?.source === source) return cached;
  evictAnalysis(spec);
  const analysis = new ModuleAnalysis(spec, source);
  rememberAnalysis(analysis);
  return analysis;
};

/** Extracts module path, domain, category, imports, exported symbols, and params from source. */
export const describeVirtualModule = (
  specifierOrKey: string,
  source: string,
): VirtualModuleDescription => analyzeVirtualModule(specifierOrKey, source).description;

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
  sourceEdges(source).imports;

export const sourceEdges = (source: string) =>
  projectSourceImports(lexSourceTokens(source), implicitStdModules, isVirtualLibrarySpecifier);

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
