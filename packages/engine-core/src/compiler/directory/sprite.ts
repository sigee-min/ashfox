import { ImportDepth } from './importDepth';
import { parseSpriteSource, type SpriteSourceUnit } from '../../project/sprite/source';
import { SpriteInputError } from '../../project/sprite/contract';
import { inputFailure, SourceFailureError } from '../../project/source/failure';
import { copySourceSpans } from '../../project/source/spans';
import type { DirectoryFile } from '../../project/directory/contract';
import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { isVirtualLibrarySpecifier, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { sha256Digest } from '../../provenance/digest';
import { countNonEmptySourceLines } from '../sourceLines';
import { compileSpriteDocument } from '../sprite/compile';
import type { SpriteProduct } from '../sprite/contract';
import type { DirectoryWorkspaceCache, SpriteModuleLookup } from './cache';

const relative = (owner: string, target: string): string => {
  if (isVirtualLibrarySpecifier(target)) return virtualLibraryLogicalPath(target);
  if (!target.startsWith('./') && !target.startsWith('../'))
    throw new Error('Sprite imports must be relative .ashfox paths');
  if (!target.endsWith('.ashfox') || /[\\\x00-\x1f]/.test(target))
    throw new Error('Invalid sprite import');
  const parts = owner.split('/').slice(0, -1);
  for (const p of target.split('/')) {
    if (p === '.') continue;
    if (p === '..') {
      if (!parts.length) throw new Error('Import escapes root');
      parts.pop();
    } else if (!p) throw new Error('Empty import path component');
    else parts.push(p);
  }
  return parts.join('/');
};

type DeclarationKind = 'masks' | 'materials';

export type SpriteLookupCache = Pick<DirectoryWorkspaceCache, 'spriteLookups' | 'spriteSymbols'>;

/** Keep lookup lifetime local to a compile or batch when there is no workspace cache. */
export const createSpriteLookupCache = (): SpriteLookupCache => ({
  spriteLookups: new Map(),
  spriteSymbols: new Map(),
});

interface SpriteGraph extends SpriteLookupCache {
  readonly files: ReadonlyMap<string, DirectoryFile>;
  readonly entry: string;
  readonly parsed: Map<string, SpriteSourceUnit>;
  readonly units: Map<string, SpriteSourceUnit>;
  readonly designsByUnit: Map<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>;
  readonly depth: ImportDepth;
  readonly usedImports: Map<string, Set<string>>;
  readonly usedDecls: Set<string>;
}

const spriteSyntaxError = (code: string, file: string, expected: string, actual: string) =>
  new SpriteInputError({ code, file, pointer: 'build', expected, actual });

const markSpriteImportUsed = (graph: SpriteGraph, path: string, alias: string): void => {
  const used = graph.usedImports.get(path) ?? new Set<string>();
  used.add(alias);
  graph.usedImports.set(path, used);
};

const symbol = (path: string, id: unknown, cache: Map<string, string>): string => {
  const key = `${path}\u0000${String(id)}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const computed = 's' + sha256Digest(path + ':' + String(id)).slice(-32);
  cache.set(key, computed);
  return computed;
};

const buildUnitLookup = (
  path: string,
  unit: SpriteSourceUnit,
  symCache: Map<string, string>,
): SpriteModuleLookup => ({
  importTargets: new Map(unit.imports.map((imp) => [imp.alias, relative(path, imp.path)])),
  declIds: {
    masks: new Set(unit.masks.map((d) => String(d.id))),
    materials: new Set(unit.materials.map((d) => String(d.id))),
  },
  exported: {
    masks: unit.masks.map((m) => ({ ...m, id: symbol(path, m.id, symCache) })),
    materials: unit.materials.map((m) => ({ ...m, id: symbol(path, m.id, symCache) })),
  },
});

const indexUnitLookups = (graph: SpriteGraph, path: string, unit: SpriteSourceUnit): void => {
  if (!graph.spriteLookups.has(path)) {
    graph.spriteLookups.set(path, buildUnitLookup(path, unit, graph.spriteSymbols));
  }
};

const spriteDepth = () =>
  new ImportDepth(
    (path) => new Error('Sprite import cycle: ' + path),
    (_path, limit) => new Error(`Sprite import depth exceeds ${limit}`),
  );

const visitUnit = (graph: SpriteGraph, path: string): void => {
  graph.depth.visit(path, () => {
    const file = graph.files.get(path);
    if (!file) throw new Error('Missing or ignored source: ' + path);
    const unit = graph.parsed.get(path) ?? parseSpriteSource(file.source, path);
    graph.parsed.set(path, unit);
    if (path !== graph.entry && unit.kind !== 'module')
      throw new Error('Import must refer to a module: ' + path);
    for (const dependency of unit.imports) visitUnit(graph, relative(path, dependency.path));
    graph.units.set(path, unit);
    indexUnitLookups(graph, path, unit);
  });
};

/** Owner path and local id named by a `local` or `alias.name` reference. */
const referenceTarget = (graph: SpriteGraph, path: string, reference: string): [string, string] => {
  const parts = reference.split('.');
  if (parts.length === 1) return [path, parts[0]!];
  if (parts.length !== 2) throw new Error('Expected local or alias.name reference');
  const targetPath = graph.spriteLookups.get(path)!.importTargets.get(parts[0]!);
  if (!targetPath) throw new Error('Unknown import alias ' + parts[0]);
  markSpriteImportUsed(graph, path, parts[0]!);
  return [targetPath, parts[1]!];
};

const resolve = (
  graph: SpriteGraph,
  path: string,
  reference: unknown,
  kind: DeclarationKind,
): string => {
  if (typeof reference !== 'string') throw new Error('Expected source reference');
  const [owner, id] = referenceTarget(graph, path, reference);
  if (!graph.spriteLookups.get(owner)!.declIds[kind].has(id))
    throw new Error(`Missing ${kind} declaration ${reference}`);
  graph.usedDecls.add(`${owner}\u0000${kind}\u0000${id}`);
  return symbol(owner, id, graph.spriteSymbols);
};

const PATTERN_MAT_KEYS = [
  'to_material',
  'mortar_material',
  'edge_material',
  'crack_material',
] as const;

const resolvePatternRefs = (graph: SpriteGraph, entry: string, rawPattern: unknown): unknown => {
  if (!rawPattern || typeof rawPattern !== 'object' || Array.isArray(rawPattern)) return rawPattern;
  const next: Record<string, unknown> = { ...(rawPattern as Record<string, unknown>) };
  for (const key of PATTERN_MAT_KEYS) {
    if (key in next) next[key] = resolve(graph, entry, next[key], 'materials');
  }
  return copySourceSpans(rawPattern, next);
};

const resolveLayer = (graph: SpriteGraph, entry: string, l: Record<string, unknown>): unknown => {
  const resolved: Record<string, unknown> = { ...l };
  if ('material' in l) resolved.material = resolve(graph, entry, l.material, 'materials');
  if ('pattern' in l) resolved.pattern = resolvePatternRefs(graph, entry, l.pattern);
  if (l.op === 'part') resolved.mask = resolve(graph, entry, l.mask, 'masks');
  return resolved;
};

type SpriteDesignLookup = ReadonlyMap<
  string,
  Readonly<Record<string, Readonly<Record<string, unknown>>>>
>;

const unitDesignLookup = (graph: SpriteGraph, unitPath: string): SpriteDesignLookup => {
  const map = new Map<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>();
  const targets = graph.spriteLookups.get(unitPath)!.importTargets;
  for (const [alias, targetPath] of targets) {
    const designs = graph.designsByUnit.get(targetPath) ?? graph.units.get(targetPath)?.designs;
    if (designs) map.set(alias, designs);
  }
  return map;
};

const resolveSpriteGraphDesigns = (graph: SpriteGraph): void => {
  const resolvedAst = resolveCrossModuleDesignGraph(
    graph.units,
    relative,
    (ownerPath, alias) => markSpriteImportUsed(graph, ownerPath, alias),
    (filePath, design, check) => {
      throw spriteSyntaxError(
        'sprite.syntax',
        filePath,
        `passing design check "${design}.${check}"`,
        'failed',
      );
    },
  );
  for (const [unitPath, designs] of resolvedAst) {
    const lowered: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const [designName, fields] of Object.entries(designs)) {
      const rec: Record<string, unknown> = {};
      for (const [field, expr] of Object.entries(fields)) {
        const val = lowerDesignValue(expr);
        if (val !== undefined) rec[field] = val;
      }
      lowered[designName] = rec;
    }
    graph.designsByUnit.set(unitPath, lowered);
  }
};

const resolveSpriteDesignScalar = (
  value: unknown,
  graph: SpriteGraph,
  unitPath: string,
  designs: SpriteDesignLookup,
): unknown => {
  if (typeof value !== 'string') return value;
  const parts = value.split('.');
  if (parts.length !== 3) return value;
  const [alias, designName, field] = parts as [string, string, string];
  const resolved = designs.get(alias)?.[designName]?.[field];
  if (resolved === undefined) return value;
  markSpriteImportUsed(graph, unitPath, alias);
  return resolved;
};

const resolveSpriteDesignValue = (
  value: unknown,
  graph: SpriteGraph,
  unitPath: string,
  designs: SpriteDesignLookup,
): unknown => {
  if (typeof value === 'string') return resolveSpriteDesignScalar(value, graph, unitPath, designs);
  if (Array.isArray(value)) {
    return value.map((item) => resolveSpriteDesignValue(item, graph, unitPath, designs));
  }
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = copySourceSpans(value, {});
  for (const [k, v] of Object.entries(value)) {
    out[k] = resolveSpriteDesignValue(v, graph, unitPath, designs);
  }
  return out;
};

const resolveDeclListDesigns = (
  graph: SpriteGraph,
  kind: DeclarationKind,
): Record<string, unknown>[] =>
  [...graph.units.keys()].flatMap((p) => {
    const base = graph.spriteLookups.get(p)!.exported[kind];
    const designs = unitDesignLookup(graph, p);
    return designs.size === 0
      ? base
      : base.map(
          (item) => resolveSpriteDesignValue(item, graph, p, designs) as Record<string, unknown>,
        );
  });

const checkSpriteHygiene = (graph: SpriteGraph): void => {
  for (const [unitPath, unit] of graph.units) {
    const used = new Set(graph.usedImports.get(unitPath) ?? []);
    for (const alias of unit.hookAliases ?? []) used.add(alias);
    const dead = unit.imports.find((i) => !used.has(i.alias));
    if (dead)
      throw spriteSyntaxError('sprite.unused-import', unitPath, 'referenced import', dead.alias);
  }
  const root = graph.units.get(graph.entry)!;
  for (const kind of ['masks', 'materials'] as const) {
    const unused = root[kind].find(
      (decl) => !graph.usedDecls.has(`${graph.entry}\u0000${kind}\u0000${String(decl.id)}`),
    );
    if (unused) {
      throw spriteSyntaxError(
        'sprite.unused-declaration',
        graph.entry,
        'used declaration',
        String(unused.id),
      );
    }
  }
  const totalDecls = root.masks.length + root.materials.length;
  if (root.imports.length > 0 || totalDecls < 4) return;
  const nonEmptyLines = countNonEmptySourceLines(graph.files.get(graph.entry)!.source);
  if (nonEmptyLines > 120) {
    throw spriteSyntaxError(
      'sprite.monolithic-entry',
      graph.entry,
      'modular imports into sprite entry',
      `${totalDecls} inline declarations across ${nonEmptyLines} non-empty lines`,
    );
  }
};

const documentOf = (graph: SpriteGraph, entry: string) => {
  const root = graph.units.get(entry)!;
  if (!root.item) throw new Error('Entry must declare sprite');
  const rootDesigns = unitDesignLookup(graph, entry);
  const resolvedRootItem =
    rootDesigns.size === 0
      ? root.item
      : (resolveSpriteDesignValue(root.item, graph, entry, rootDesigns) as Record<string, unknown>);
  const layers = (resolvedRootItem.layers as Record<string, unknown>[]).map((l) =>
    resolveLayer(graph, entry, l),
  );
  const masks = resolveDeclListDesigns(graph, 'masks');
  const materials = resolveDeclListDesigns(graph, 'materials');
  checkSpriteHygiene(graph);
  const item: Record<string, unknown> = { ...resolvedRootItem, layers };
  return { masks, materials, item };
};

const resolveFailure = (entry: string, error: unknown) =>
  error instanceof SpriteInputError
    ? error.detail
    : {
        code: 'sprite.resolve',
        file: entry,
        expected: 'closed sprite source graph',
        actual: error instanceof Error ? error.message : String(error),
      };

const createSpriteGraph = (
  files: ReadonlyMap<string, DirectoryFile>,
  entry: string,
  parsed: Map<string, SpriteSourceUnit>,
  cache: SpriteLookupCache = createSpriteLookupCache(),
): SpriteGraph => ({
  files,
  entry,
  parsed,
  units: new Map(),
  designsByUnit: new Map(),
  spriteLookups: cache.spriteLookups,
  spriteSymbols: cache.spriteSymbols,
  depth: spriteDepth(),
  usedImports: new Map(),
  usedDecls: new Set(),
});

const resolveSpriteGraph = (graph: SpriteGraph): void => {
  visitUnit(graph, graph.entry);
  resolveSpriteGraphDesigns(graph);
};

export const prepareDirectorySprite = (
  files: ReadonlyMap<string, DirectoryFile>,
  entry: string,
  parsed: Map<string, SpriteSourceUnit>,
  cache?: SpriteLookupCache,
) => {
  const graph = createSpriteGraph(files, entry, parsed, cache);
  try {
    resolveSpriteGraph(graph);
    const raw = documentOf(graph, entry);
    return {
      ok: true as const,
      canvas: raw.item.canvas,
      compile: () => {
        try {
          return compileSpriteDocument(raw, entry);
        } catch (error) {
          return { ok: false as const, diagnostics: [resolveFailure(entry, error)] };
        }
      },
      paths: [...graph.units.keys()].sort(),
    };
  } catch (error) {
    return {
      ok: false as const,
      result: { ok: false as const, diagnostics: [resolveFailure(entry, error)] },
      paths: [...graph.units.keys()],
    };
  }
};

export const compileDirectorySprite = (...args: Parameters<typeof prepareDirectorySprite>) => {
  const prepared = prepareDirectorySprite(...args);
  return { result: prepared.ok ? prepared.compile() : prepared.result, paths: prepared.paths };
};

interface CompiledModuleTile {
  readonly product: SpriteProduct;
  readonly roughness: number;
  readonly metallic: number;
  readonly normalStrength: number;
}

/** Compiles an exported `tile` block from a parsed `std/sprite/tile/*` module using the sprite compiler. */
export const compileExportedModuleTile = (
  files: ReadonlyMap<string, DirectoryFile>,
  modulePath: string,
  tileId: string,
  parsed: Map<string, SpriteSourceUnit> = new Map(),
  cache?: SpriteLookupCache,
): CompiledModuleTile => {
  const graph = createSpriteGraph(files, modulePath, parsed, cache);
  resolveSpriteGraph(graph);
  const unit = graph.units.get(modulePath)!;
  const tileDecl = unit.tiles?.find((t) => t.id === tileId);
  if (!tileDecl) throw new Error(`Missing exported tile "${tileId}" in ${modulePath}`);
  const layers = tileDecl.layers.map((l) => resolveLayer(graph, modulePath, l));
  const masks = resolveDeclListDesigns(graph, 'masks');
  const materials = resolveDeclListDesigns(graph, 'materials');
  const built = compileSpriteDocument(
    {
      masks,
      materials,
      item: {
        id: tileDecl.id,
        profile: tileDecl.profile,
        canvas: tileDecl.canvas,
        layers,
      },
    },
    modulePath,
  );
  if (!built.ok) {
    throw new SourceFailureError(built.diagnostics.map(inputFailure));
  }
  return {
    product: built.products[0]!,
    roughness: tileDecl.roughness,
    metallic: tileDecl.metallic,
    normalStrength: tileDecl.normalStrength,
  };
};
