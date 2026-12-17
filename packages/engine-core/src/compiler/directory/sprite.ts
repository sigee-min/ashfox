import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { inputFailures, SourceFailureError } from '../../project/source/failure';
import { copySourceSpans } from '../../project/source/spans';
import { SpriteInputError } from '../../project/sprite/contract';
import { parseSpriteSource, type SpriteSourceUnit } from '../../project/sprite/source';
import { sha256Digest } from '../../provenance/digest';
import { countNonEmptySourceLines } from '../sourceLines';
import { compileSpriteDocument } from '../sprite/compile';
import type { SpriteProduct } from '../sprite/contract';
import { assetImportResolver, ImportDepth } from './imports';
import {
  type DirectoryWorkspaceCache,
  type FilesByPath,
  type SpriteModuleLookup,
  type SpriteWorkspaceCache,
} from './workspace';

const spriteRelative = assetImportResolver('sprite.resolve', SpriteInputError);
const PATTERN_MAT_KEYS = [
  'to_material',
  'mortar_material',
  'edge_material',
  'crack_material',
] as const;

export type SpriteLookupCache = Pick<DirectoryWorkspaceCache, 'spriteLookups' | 'spriteSymbols'>;

type SpriteDeclKind = 'masks' | 'materials';
type SpriteDesignLookup = ReadonlyMap<
  string,
  Readonly<Record<string, Readonly<Record<string, unknown>>>>
>;

interface SpriteGraph extends SpriteLookupCache {
  readonly files: FilesByPath;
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

const spriteSymbol = (path: string, id: unknown, cache: Map<string, string>): string => {
  const key = `${path}\u0000${String(id)}`;
  let computed = cache.get(key);
  if (!computed) {
    computed = 's' + sha256Digest(path + ':' + String(id)).slice(-32);
    cache.set(key, computed);
  }
  return computed;
};

const markSpriteImportUsed = (graph: SpriteGraph, path: string, alias: string): void => {
  const used = graph.usedImports.get(path) ?? new Set<string>();
  used.add(alias);
  graph.usedImports.set(path, used);
};

const visitSpriteUnit = (graph: SpriteGraph, path: string): void => {
  graph.depth.visit(path, () => {
    const file = graph.files.get(path);
    if (!file) throw new Error('Missing or ignored source: ' + path);
    const unit = graph.parsed.get(path) ?? parseSpriteSource(file.source, path);
    graph.parsed.set(path, unit);
    if (path !== graph.entry && unit.kind !== 'module') {
      throw new Error('Import must refer to a module: ' + path);
    }
    for (const dep of unit.imports) visitSpriteUnit(graph, spriteRelative(path, dep, graph.files));
    graph.units.set(path, unit);
    if (!graph.spriteLookups.has(path)) {
      const sym = graph.spriteSymbols;
      const lookup: SpriteModuleLookup = {
        importTargets: new Map(
          unit.imports.map((imp) => [imp.alias, spriteRelative(path, imp.path)]),
        ),
        declIds: {
          masks: new Set(unit.masks.map((d) => String(d.id))),
          materials: new Set(unit.materials.map((d) => String(d.id))),
        },
        exported: {
          masks: unit.masks.map((m) => ({
            ...m,
            id: spriteSymbol(path, m.id, sym),
          })),
          materials: unit.materials.map((m) => ({
            ...m,
            id: spriteSymbol(path, m.id, sym),
          })),
        },
      };
      graph.spriteLookups.set(path, lookup);
    }
  });
};

const resolveSpriteRef = (
  graph: SpriteGraph,
  path: string,
  reference: unknown,
  kind: SpriteDeclKind,
): string => {
  if (typeof reference !== 'string') throw new Error('Expected source reference');
  const parts = reference.split('.');
  let owner = path;
  let id = parts[0]!;
  if (parts.length === 2) {
    const targetPath = graph.spriteLookups.get(path)!.importTargets.get(parts[0]!);
    if (!targetPath) throw new Error('Unknown import alias ' + parts[0]);
    markSpriteImportUsed(graph, path, parts[0]!);
    owner = targetPath;
    id = parts[1]!;
  } else if (parts.length !== 1) {
    throw new Error('Expected local or alias.name reference');
  }
  if (!graph.spriteLookups.get(owner)!.declIds[kind].has(id)) {
    throw new Error(`Missing ${kind} declaration ${reference}`);
  }
  graph.usedDecls.add(`${owner}\u0000${kind}\u0000${id}`);
  return spriteSymbol(owner, id, graph.spriteSymbols);
};

const resolveSpriteDesignValue = (
  value: unknown,
  graph: SpriteGraph,
  unitPath: string,
  designs: SpriteDesignLookup,
): unknown => {
  if (typeof value === 'string') {
    const parts = value.split('.');
    if (parts.length !== 3) return value;
    const resolved = designs.get(parts[0]!)?.[parts[1]!]?.[parts[2]!];
    if (resolved === undefined) return value;
    markSpriteImportUsed(graph, unitPath, parts[0]!);
    return resolved;
  }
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

const unitDesignLookup = (graph: SpriteGraph, unitPath: string): SpriteDesignLookup => {
  const map = new Map<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>();
  for (const [alias, targetPath] of graph.spriteLookups.get(unitPath)!.importTargets) {
    const designs = graph.designsByUnit.get(targetPath) ?? graph.units.get(targetPath)?.designs;
    if (designs) map.set(alias, designs);
  }
  return map;
};

const checkSpriteHygiene = (graph: SpriteGraph): void => {
  for (const [unitPath, unit] of graph.units) {
    const used = new Set(graph.usedImports.get(unitPath) ?? []);
    for (const alias of unit.hookAliases ?? []) used.add(alias);
    const dead = unit.imports.find((i) => !used.has(i.alias));
    if (dead) {
      throw spriteSyntaxError('sprite.unused-import', unitPath, 'referenced import', dead.alias);
    }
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

const resolveSpriteGraph = (
  files: FilesByPath,
  entry: string,
  parsed: Map<string, SpriteSourceUnit>,
  cache: SpriteLookupCache = {
    spriteLookups: new Map(),
    spriteSymbols: new Map(),
  },
  units: Map<string, SpriteSourceUnit> = new Map(),
): SpriteGraph => {
  const graph: SpriteGraph = {
    files,
    entry,
    parsed,
    units,
    designsByUnit: new Map(),
    spriteLookups: cache.spriteLookups,
    spriteSymbols: cache.spriteSymbols,
    depth: new ImportDepth(
      (path) => new Error('Sprite import cycle: ' + path),
      (_path, limit) => new Error(`Sprite import depth exceeds ${limit}`),
    ),
    usedImports: new Map(),
    usedDecls: new Set(),
  };
  visitSpriteUnit(graph, entry);
  const resolvedAst = resolveCrossModuleDesignGraph(
    graph.units,
    spriteRelative,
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
  return graph;
};

const resolveSpritePatternRefs = (
  graph: SpriteGraph,
  entry: string,
  rawPattern: unknown,
): unknown => {
  if (!rawPattern || typeof rawPattern !== 'object' || Array.isArray(rawPattern)) return rawPattern;
  const next: Record<string, unknown> = {
    ...(rawPattern as Record<string, unknown>),
  };
  for (const key of PATTERN_MAT_KEYS) {
    if (key in next) next[key] = resolveSpriteRef(graph, entry, next[key], 'materials');
  }
  return copySourceSpans(rawPattern, next);
};

const buildRawSpriteDocument = (
  graph: SpriteGraph,
  entry: string,
  baseItem: Readonly<Record<string, unknown>>,
  checkHygiene: boolean,
) => {
  const designs = unitDesignLookup(graph, entry);
  const resolved =
    designs.size === 0
      ? baseItem
      : (resolveSpriteDesignValue(baseItem, graph, entry, designs) as Record<string, unknown>);
  const layers = (resolved.layers as readonly Record<string, unknown>[]).map((l) => {
    const next: Record<string, unknown> = { ...l };
    if ('material' in l) next.material = resolveSpriteRef(graph, entry, l.material, 'materials');
    if ('pattern' in l) next.pattern = resolveSpritePatternRefs(graph, entry, l.pattern);
    if (l.op === 'part') next.mask = resolveSpriteRef(graph, entry, l.mask, 'masks');
    return next;
  });
  const resolveDeclList = (kind: SpriteDeclKind) =>
    [...graph.units.keys()].flatMap((p) => {
      const base = graph.spriteLookups.get(p)!.exported[kind];
      const unitDesigns = unitDesignLookup(graph, p);
      return unitDesigns.size === 0
        ? base
        : base.map(
            (item) =>
              resolveSpriteDesignValue(item, graph, p, unitDesigns) as Record<string, unknown>,
          );
    });
  const masks = resolveDeclList('masks');
  const materials = resolveDeclList('materials');
  if (checkHygiene) checkSpriteHygiene(graph);
  const item: Record<string, unknown> = { ...resolved, layers };
  return { masks, materials, item };
};

const spriteFailureDetail = (entry: string, error: unknown) =>
  error instanceof SpriteInputError
    ? error.detail
    : {
        code: 'sprite.resolve',
        file: entry,
        expected: 'closed sprite source graph',
        actual: error instanceof Error ? error.message : String(error),
      };

const prepareDirectorySprite = (
  files: FilesByPath,
  entry: string,
  parsed: Map<string, SpriteSourceUnit>,
  cache?: SpriteLookupCache,
  tileId?: string,
) => {
  const units = new Map<string, SpriteSourceUnit>();
  try {
    const graph = resolveSpriteGraph(files, entry, parsed, cache, units);
    const root = graph.units.get(entry)!;
    const raw =
      tileId === undefined
        ? (() => {
            if (!root.item) throw new Error('Entry must declare sprite');
            return buildRawSpriteDocument(graph, entry, root.item, true);
          })()
        : (() => {
            const tile = root.tiles?.find((t) => t.id === tileId);
            if (!tile) throw new Error(`Missing exported tile "${tileId}" in ${entry}`);
            const { id, profile, canvas, layers } = tile;
            return buildRawSpriteDocument(graph, entry, { id, profile, canvas, layers }, false);
          })();
    return {
      ok: true as const,
      canvas: raw.item.canvas,
      compile: () => {
        try {
          return compileSpriteDocument(raw, entry);
        } catch (error) {
          return {
            ok: false as const,
            diagnostics: [spriteFailureDetail(entry, error)],
          };
        }
      },
      paths: [...units.keys()].sort(),
    };
  } catch (error) {
    return {
      ok: false as const,
      result: {
        ok: false as const,
        diagnostics: [spriteFailureDetail(entry, error)],
      },
      paths: [...units.keys()].sort(),
    };
  }
};

export const resolveWorkspaceSprite = (
  files: FilesByPath,
  path: string,
  cache: SpriteWorkspaceCache,
  tileId?: string,
) => {
  const { spriteProducts, spriteUnits } = cache;
  const key = tileId === undefined ? path : `${path}#${tileId}`;
  const cached = spriteProducts.get(key);
  if (cached) {
    return {
      ok: true as const,
      canvas: cached.canvas,
      paths: cached.paths,
      compile: () => cached.result,
    };
  }
  const prepared = prepareDirectorySprite(files, path, spriteUnits, cache, tileId);
  if (!prepared.ok) return prepared;
  const { canvas, paths } = prepared;
  return {
    ...prepared,
    compile: () => {
      const painted = spriteProducts.get(key);
      if (painted) return painted.result;
      const result = prepared.compile();
      if (result.ok) spriteProducts.set(key, { result, paths, canvas });
      return result;
    },
  };
};

export const compileWorkspaceSprite = (...args: Parameters<typeof resolveWorkspaceSprite>) => {
  const prepared = resolveWorkspaceSprite(...args);
  return {
    result: prepared.ok ? prepared.compile() : prepared.result,
    paths: prepared.paths,
  };
};

export const compileExportedModuleTile = (
  files: FilesByPath,
  modulePath: string,
  tileId: string,
  parsed: Map<string, SpriteSourceUnit> = new Map(),
  cache?: SpriteLookupCache,
): {
  readonly product: SpriteProduct;
  readonly roughness: number;
  readonly metallic: number;
  readonly normalStrength: number;
} => {
  const graph = resolveSpriteGraph(files, modulePath, parsed, cache);
  const tile = graph.units.get(modulePath)!.tiles?.find((t) => t.id === tileId);
  if (!tile) throw new Error(`Missing exported tile "${tileId}" in ${modulePath}`);
  const { id, profile, canvas, layers } = tile;
  const raw = buildRawSpriteDocument(graph, modulePath, { id, profile, canvas, layers }, false);
  const built = compileSpriteDocument(raw, modulePath);
  if (!built.ok) throw new SourceFailureError(built.diagnostics.flatMap(inputFailures));
  return {
    product: built.products[0]!,
    roughness: tile.roughness,
    metallic: tile.metallic,
    normalStrength: tile.normalStrength,
  };
};
