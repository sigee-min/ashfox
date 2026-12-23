import {
  assertFloraCanvas,
  assertFloraCapacity,
  FLORA_CATALOG_PATH,
  floraSourcePaths,
  standardFloraCellIds,
  standardFloraPathMap,
  type FloraCellId,
} from '../../project/directory/worldFlora';
import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import {
  readProvenanceEntry,
  sourcesMatch,
  writeProvenanceEntry,
} from '../../project/source/cache';
import { inputFailures, SourceFailureError } from '../../project/source/failure';
import { copySourceSpans } from '../../project/source/spans';
import { SpriteInputError } from '../../project/sprite/contract';
import { readCanvasDims } from '../../project/sprite/readLayer';
import { parseSpriteSource, type SpriteSourceUnit } from '../../project/sprite/source';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { sha256Digest } from '../../provenance/digest';
import { compileSpriteDocument } from '../sprite/compile';
import type { SpriteProduct } from '../sprite/contract';
import {
  assetImportResolver,
  findUnusedImport,
  ImportDepth,
  recordImportUse,
  substituteDesignRefs,
} from './imports';
import {
  createSpriteWorkspaceCache,
  type DirectoryWorkspaceCache,
  type SpriteModuleLookup,
  type SpriteWorkspaceCache,
} from './workspace';
import { countNonEmptySourceLines, readUnit, type FilesByPath } from './units';

const spriteRelative = assetImportResolver('sprite.resolve', SpriteInputError);
const PATTERN_MAT_KEYS = [
  'to_material',
  'mortar_material',
  'edge_material',
  'crack_material',
] as const;

type SpriteLookupCache = Pick<DirectoryWorkspaceCache, 'spriteLookups' | 'spriteSymbols'>;
type SpriteDeclKind = 'masks' | 'materials' | 'finishes';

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

const visitSpriteUnit = (graph: SpriteGraph, path: string): void => {
  graph.depth.visit(path, () => {
    const file = graph.files.get(path);
    if (!file) throw new Error('Missing or ignored source: ' + path);
    const unit = readUnit(graph.parsed, parseSpriteSource, file.source, path);
    if (path !== graph.entry && unit.kind !== 'module') {
      throw new Error('Import must refer to a module: ' + path);
    }
    for (const dep of unit.imports) visitSpriteUnit(graph, spriteRelative(path, dep, graph.files));
    graph.units.set(path, unit);
    const cachedLookup = readProvenanceEntry<SpriteModuleLookup, SpriteSourceUnit>(
      graph.spriteLookups,
      path,
      (prevUnit) => prevUnit === unit,
    );
    if (!cachedLookup.hit) {
      const sym = graph.spriteSymbols;
      const lookup: SpriteModuleLookup = {
        importTargets: new Map(
          unit.imports.map((imp) => [imp.alias, spriteRelative(path, imp.path)]),
        ),
        declIds: {
          masks: new Set(unit.masks.map((d) => String(d.id))),
          materials: new Set(unit.materials.map((d) => String(d.id))),
          finishes: new Set(unit.finishes.map((d) => String(d.id))),
        },
        exported: {
          masks: unit.masks.map((m) => ({ ...m, id: spriteSymbol(path, m.id, sym) })),
          materials: unit.materials.map((m) => ({ ...m, id: spriteSymbol(path, m.id, sym) })),
          finishes: unit.finishes.map((f) => ({ ...f, id: spriteSymbol(path, f.id, sym) })),
        },
      };
      writeProvenanceEntry(graph.spriteLookups, path, lookup, unit);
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
    recordImportUse(graph.usedImports, path, parts[0]!);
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

const resolveSpriteDesigns = (graph: SpriteGraph, unitPath: string, value: unknown): unknown => {
  const targets = graph.spriteLookups.get(unitPath)!.importTargets;
  if (targets.size === 0) return value;
  return substituteDesignRefs(
    value,
    (alias, design, field) => {
      const targetPath = targets.get(alias);
      if (!targetPath) return undefined;
      const designs = graph.designsByUnit.get(targetPath) ?? graph.units.get(targetPath)?.designs;
      const resolved = designs?.[design]?.[field];
      if (resolved !== undefined) recordImportUse(graph.usedImports, unitPath, alias);
      return resolved;
    },
    { preserveSpans: true },
  );
};

const checkSpriteHygiene = (graph: SpriteGraph): void => {
  const dead = findUnusedImport(graph.units, graph.usedImports);
  if (dead) {
    throw spriteSyntaxError('sprite.unused-import', dead.path, 'referenced import', dead.alias);
  }
  const root = graph.units.get(graph.entry)!;
  for (const kind of ['masks', 'materials', 'finishes'] as const) {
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
  const totalDecls = root.masks.length + root.materials.length + root.finishes.length;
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
  cache: SpriteLookupCache = { spriteLookups: new Map(), spriteSymbols: new Map() },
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
    (ownerPath, alias) => recordImportUse(graph.usedImports, ownerPath, alias),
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

const buildRawSpriteDocument = (
  graph: SpriteGraph,
  entry: string,
  baseItem: Readonly<Record<string, unknown>>,
  checkHygiene: boolean,
) => {
  const resolved = resolveSpriteDesigns(graph, entry, baseItem) as Record<string, unknown>;
  const layers = (resolved.layers as readonly Record<string, unknown>[]).map((l) => {
    const next: Record<string, unknown> = { ...l };
    if ('material' in l) next.material = resolveSpriteRef(graph, entry, l.material, 'materials');
    if ('pattern' in l && l.pattern && typeof l.pattern === 'object' && !Array.isArray(l.pattern)) {
      const pat: Record<string, unknown> = { ...(l.pattern as Record<string, unknown>) };
      for (const key of PATTERN_MAT_KEYS) {
        if (key in pat) pat[key] = resolveSpriteRef(graph, entry, pat[key], 'materials');
      }
      next.pattern = copySourceSpans(l.pattern, pat);
    }
    const shade = l.shade as Readonly<Record<string, unknown>> | undefined;
    if (shade && 'finish' in shade) {
      const finish = resolveSpriteRef(graph, entry, shade.finish, 'finishes');
      next.shade = copySourceSpans(shade, { ...shade, finish });
    }
    if (l.op === 'part') next.mask = resolveSpriteRef(graph, entry, l.mask, 'masks');
    return next;
  });
  const masks: Record<string, unknown>[] = [];
  const materials: Record<string, unknown>[] = [];
  const finishes: Record<string, unknown>[] = [];
  for (const p of graph.units.keys()) {
    const exp = graph.spriteLookups.get(p)!.exported;
    for (const item of exp.masks) {
      masks.push(resolveSpriteDesigns(graph, p, item) as Record<string, unknown>);
    }
    for (const item of exp.materials) {
      materials.push(resolveSpriteDesigns(graph, p, item) as Record<string, unknown>);
    }
    for (const item of exp.finishes) {
      finishes.push(resolveSpriteDesigns(graph, p, item) as Record<string, unknown>);
    }
  }
  if (checkHygiene) checkSpriteHygiene(graph);
  const item = { ...resolved, layers } as Record<string, unknown>;
  return { masks, materials, finishes, item };
};

const exportedTile = (unit: SpriteSourceUnit, tileId: string) =>
  unit.tiles && Object.hasOwn(unit.tiles, tileId) ? unit.tiles[tileId] : undefined;

export const compileWorkspaceSprite = (
  files: FilesByPath,
  path: string,
  cache: SpriteWorkspaceCache,
  tileId?: string,
  onCanvas?: (canvas: unknown) => void,
) => {
  const { spriteProducts, spriteUnits } = cache;
  const key = tileId === undefined ? path : `${path}#${tileId}`;
  const readSource = (filePath: string) => files.get(filePath)?.source;
  const cached = readProvenanceEntry<
    NonNullable<ReturnType<typeof spriteProducts.get>>,
    ReadonlyMap<string, string | undefined>
  >(spriteProducts, key, (sources) => sourcesMatch(sources, readSource));
  if (cached.hit) {
    onCanvas?.(cached.value.canvas);
    return { result: cached.value.result, paths: cached.value.paths };
  }
  const units = new Map<string, SpriteSourceUnit>();
  try {
    const graph = resolveSpriteGraph(files, path, spriteUnits, cache, units);
    const root = graph.units.get(path)!;
    let baseItem: Readonly<Record<string, unknown>>;
    if (tileId === undefined) {
      if (!root.item) throw new Error('Entry must declare sprite');
      baseItem = root.item;
    } else {
      const tile = exportedTile(root, tileId);
      if (!tile) throw new Error(`Missing exported tile "${tileId}" in ${path}`);
      baseItem = { id: tile.id, profile: tile.profile, canvas: tile.canvas, layers: tile.layers };
    }
    const raw = buildRawSpriteDocument(graph, path, baseItem, tileId === undefined);
    onCanvas?.(raw.item.canvas);
    const paths = [...units.keys()].sort();
    const result = compileSpriteDocument(raw, path);
    if (result.ok) {
      const sources = new Map<string, string | undefined>(paths.map((p) => [p, readSource(p)]));
      writeProvenanceEntry(
        spriteProducts,
        key,
        { result, paths, canvas: raw.item.canvas },
        sources,
      );
    }
    return { result, paths };
  } catch (error) {
    const detail =
      error instanceof SpriteInputError
        ? error.detail
        : {
            code: 'sprite.resolve',
            file: path,
            expected: 'closed sprite source graph',
            actual: error instanceof Error ? error.message : String(error),
          };
    return {
      result: { ok: false as const, diagnostics: [detail] },
      paths: [...units.keys()].sort(),
    };
  }
};

export const compileExportedModuleTile = (
  files: FilesByPath,
  modulePath: string,
  tileId: string,
  parsed: Map<string, SpriteSourceUnit> = new Map(),
  cache?: SpriteLookupCache,
) => {
  const { result } = compileWorkspaceSprite(
    files,
    modulePath,
    {
      spriteUnits: parsed,
      spriteLookups: cache?.spriteLookups ?? new Map(),
      spriteSymbols: cache?.spriteSymbols ?? new Map(),
      spriteProducts: new Map(),
    },
    tileId,
  );
  if (!result.ok) throw new SourceFailureError(result.diagnostics.flatMap(inputFailures));
  const { roughness, metallic, normalStrength } = exportedTile(parsed.get(modulePath)!, tileId)!;
  return { product: result.products[0]!, roughness, metallic, normalStrength };
};

const projectFloraCells = (files: FilesByPath, spriteUnits: Map<string, SpriteSourceUnit>) => {
  const cells = new Map<FloraCellId, string>();
  const file = files.get(FLORA_CATALOG_PATH);
  if (!file) return cells;
  const catalog = readUnit(spriteUnits, parseSpriteSource, file.source, file.path);
  const invalid =
    catalog.kind !== 'module' ||
    catalog.materials.length > 0 ||
    catalog.masks.length > 0 ||
    catalog.finishes.length > 0 ||
    Boolean(
      catalog.tiles ||
      catalog.designs ||
      catalog.rawDesigns ||
      catalog.hookAliases ||
      catalog.designChecks,
    ) ||
    catalog.outputs.length > 0 ||
    catalog.previews.length > 0;
  if (invalid) throw new Error(`${file.path} must be an import-only flora module`);
  for (const { alias, path } of catalog.imports) {
    const target = resolveImportPath(file.path, path);
    if (!target || !files.has(target)) {
      throw new Error(`Unresolved flora sprite ${path} in ${file.path}`);
    }
    if (standardFloraCellIds().includes(alias)) {
      throw new Error(`Duplicate flora cell ${alias} in ${file.path}`);
    }
    cells.set(alias, target);
  }
  return cells;
};

export const resolveWorldFloraSprites = (
  filesByPath: FilesByPath,
  cache: SpriteWorkspaceCache = createSpriteWorkspaceCache(),
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const sources = floraSourcePaths(projectFloraCells(filesByPath, cache.spriteUnits));
  assertFloraCapacity(sources.size);
  const stdPaths = standardFloraPathMap();
  const paths: string[] = filesByPath.has(FLORA_CATALOG_PATH) ? [FLORA_CATALOG_PATH] : [];
  const seenKeys = new Set<string>();
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  for (const [id, spritePath] of sources) {
    const stdPath = stdPaths.get(id);
    const target: readonly [string, string | undefined] | null = filesByPath.has(spritePath)
      ? [spritePath, undefined]
      : stdPath && filesByPath.has(stdPath)
        ? [stdPath, id]
        : null;
    if (!target) continue;
    const [path, tileId] = target;
    const key = tileId ? `${path}#${tileId}` : path;
    const { result, paths: usedPaths } = compileWorkspaceSprite(
      filesByPath,
      path,
      cache,
      tileId,
      (canvas) => assertFloraCanvas(path, ...readCanvasDims(path, canvas)),
    );
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      paths.push(...usedPaths);
    }
    if (!result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${path}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    floraSprites.set(id, result.products[0]!);
  }
  return { floraSprites, paths };
};
