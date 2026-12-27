import { compareText } from '@ashfox/internal-contracts';
import { lexProgramSource, type ProgramToken } from '../program/syntax/lex';

import type { VirtualLibraryDescriptor, VirtualModuleDescription } from './contract';
import { parseModuleHeader, projectModuleDescription, projectSourceImports } from './projection';

const VIRTUAL_SPECIFIER_RE =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z][a-z0-9_]*){1,5}$/;
const LIBRARY_ROOT = 'library/';
const ASHFOX_EXT = '.ashfox';

/** Returns true when `spec` is a canonical virtual specifier with a provider and a subpath. */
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
  if (!logicalPath.startsWith(LIBRARY_ROOT) || !logicalPath.endsWith(ASHFOX_EXT)) {
    return null;
  }
  const spec = logicalPath.slice(LIBRARY_ROOT.length, -ASHFOX_EXT.length);
  return isVirtualLibrarySpecifier(spec) ? spec : null;
};

/** Returns true when `logicalPath` points to a canonical `library/<provider>/**` module path. */
export const isLibraryLogicalPath = (logicalPath: string): boolean =>
  virtualLibrarySpecifierFromPath(logicalPath) !== null;

export const isLibraryAssetPath = (path: string): boolean =>
  /^library\/(?:@[^/]+\/)?[^/]+\/asset\//u.test(path) && isLibraryLogicalPath(path);

export const resolveImportPath = (ownerPath: string, specifier: string): string | null => {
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

const lexSourceTokens = (source: string): readonly ProgramToken[] =>
  lexProgramSource(source).tokens.filter((t) => t.kind !== 'eof');

const moduleDescriptor = (spec: string, readUnitId: () => string): VirtualLibraryDescriptor => {
  const id = spec.replace(/^(?:@[^/]+\/)?[^/]+\//u, '');
  const segments = id.split('/');
  return Object.freeze({
    specifier: spec,
    id,
    logicalPath: virtualLibraryLogicalPath(spec),
    domain: segments[0]!,
    category: segments[1] ?? '',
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
const analyzeVirtualModule = (spec: string, source: string): ModuleAnalysis => {
  if (!isVirtualLibrarySpecifier(spec)) throw new Error('Invalid library specifier: ' + spec);
  const cached = analysisCache.get(spec);
  if (cached?.source === source) return cached;
  evictAnalysis(spec);
  const analysis = new ModuleAnalysis(spec, source);
  rememberAnalysis(analysis);
  return analysis;
};

/** Extracts module path, domain, category, imports, exported symbols, and params from source. */
export const describeVirtualModule = (
  specifier: string,
  source: string,
): VirtualModuleDescription => analyzeVirtualModule(specifier, source).description;

/** Enumerates canonical modules in specifier order without inspecting source. */
export const listVirtualModuleAnalyses = (
  virtualLibraries: ReadonlyMap<string, string>,
  prefix?: string,
): readonly ModuleAnalysis[] => {
  const base = prefix?.trim().replace(/^\/+|\/+$/gu, '');
  return [...virtualLibraries.entries()]
    .filter(
      ([spec]) =>
        isVirtualLibrarySpecifier(spec) && (!base || spec === base || spec.startsWith(`${base}/`)),
    )
    .sort(([a], [b]) => compareText(a, b))
    .map(([spec, source]) => analyzeVirtualModule(spec, source));
};

/** Returns sorted descriptors for every valid virtual entry in `virtualLibraries`. */
export const listVirtualLibraries = (
  virtualLibraries: ReadonlyMap<string, string>,
): readonly VirtualLibraryDescriptor[] => filterVirtualLibraries(virtualLibraries);

/** Filters virtual library descriptors by optional domain/category/module prefix. */
export const filterVirtualLibraries = (
  virtualLibraries: ReadonlyMap<string, string>,
  prefix?: string,
): readonly VirtualLibraryDescriptor[] =>
  Object.freeze(listVirtualModuleAnalyses(virtualLibraries, prefix).map((item) => item.descriptor));

export const extractSourceImports = (source: string): readonly string[] =>
  sourceEdges(source).imports;

export const sourceEdges = (source: string) =>
  projectSourceImports(lexSourceTokens(source), isVirtualLibrarySpecifier);
