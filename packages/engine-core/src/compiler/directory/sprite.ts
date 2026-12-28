import { rampFromProfile } from '../../textures/oklch';
import { expandRampFive } from '../../textures/paletteRamp';
import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import {
  readProvenanceEntry,
  sourcesMatch,
  writeProvenanceEntry,
} from '../../project/source/cache';
import { keySourceSpan } from '../../project/source/spans';
import { SpriteInputError } from '../../project/sprite/contract';
import { parseSpriteSource, type SpriteSourceUnit } from '../../project/sprite/source';
import { sha256Digest } from '../../provenance/digest';
import { compileSpriteDocument } from '../sprite/compile';
import {
  assetImportResolver,
  findUnusedImport,
  ImportDepth,
  recordImportUse,
  substituteDesignRefs,
} from './imports';
import { type SpriteModuleLookup, type SpriteWorkspaceCache } from './workspace';
import { countNonEmptySourceLines, readUnit, type FilesByPath } from './units';

const spriteRelative = assetImportResolver('sprite.resolve', SpriteInputError);
type SpriteLookupCache = Pick<SpriteWorkspaceCache, 'spriteLookups' | 'spriteSymbols'>;
type SpriteDeclKind = 'masks' | 'materials' | 'finishes';

interface SpriteGraph extends SpriteLookupCache {
  readonly files: FilesByPath;
  readonly entry: string;
  readonly parsed: Map<string, SpriteSourceUnit>;
  readonly units: Map<string, SpriteSourceUnit>;
  readonly designsByUnit: Map<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>;
  readonly depth: ImportDepth;
  readonly usedImports: Map<string, Set<string>>;
  readonly parts: Map<string, { owner: string; part: Record<string, unknown> }>;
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
    for (const part of unit.parts) {
      const id = spriteSymbol(path, part.id, graph.spriteSymbols);
      if (graph.parts.has(id))
        throw new SpriteInputError({
          code: 'sprite.contract',
          file: path,
          ...keySourceSpan(part, ''),
          expected: 'unique part',
          actual: String(part.id),
        });
      graph.parts.set(id, { owner: path, part });
    }
    const cachedLookup = readProvenanceEntry<SpriteModuleLookup, SpriteSourceUnit>(
      graph.spriteLookups,
      path,
      (prevUnit) => prevUnit === unit,
    );
    if (!cachedLookup.hit) {
      const sym = graph.spriteSymbols;
      const lookup: SpriteModuleLookup = {
        importTargets: new Map(
          unit.imports.map((imp) => [imp.alias, spriteRelative(path, imp.path, graph.files)]),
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
  kind: SpriteDeclKind | 'parts',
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
  const symbol = spriteSymbol(owner, id, graph.spriteSymbols);
  if (
    !(kind === 'parts'
      ? graph.parts.has(symbol)
      : graph.spriteLookups.get(owner)!.declIds[kind].has(id))
  ) {
    throw new Error(`Missing ${kind} declaration ${reference}`);
  }
  graph.usedDecls.add(`${owner}\u0000${kind}\u0000${id}`);
  return symbol;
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
  for (const kind of ['masks', 'materials', 'finishes', 'parts'] as const) {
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
  const totalDecls =
    root.masks.length + root.materials.length + root.finishes.length + root.parts.length;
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
  cache: SpriteWorkspaceCache,
  units: Map<string, SpriteSourceUnit>,
): SpriteGraph => {
  const graph: SpriteGraph = {
    files,
    entry,
    parsed: cache.spriteUnits,
    units,
    designsByUnit: new Map(),
    spriteLookups: cache.spriteLookups,
    spriteSymbols: cache.spriteSymbols,
    depth: new ImportDepth(
      (path) => new Error('Sprite import cycle: ' + path),
      (_path, limit) => new Error(`Sprite import depth exceeds ${limit}`),
    ),
    usedImports: new Map(),
    parts: new Map(),
    usedDecls: new Set(),
  };
  visitSpriteUnit(graph, entry);
  const resolvedAst = resolveCrossModuleDesignGraph(
    graph.units,
    (owner, spec) => spriteRelative(owner, spec, files),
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
    if (cache.designOverride?.path === unitPath) lowered.palette = cache.designOverride.fields;
    graph.designsByUnit.set(unitPath, lowered);
  }
  return graph;
};

const resolveMaterialRamp = (
  graph: SpriteGraph,
  path: string,
  material: Record<string, unknown>,
) => {
  const { profile, ramp, ...fields } = material;
  if (profile === undefined) return material;
  if (
    typeof profile !== 'string' ||
    !Array.isArray(ramp) ||
    ramp.length !== 1 ||
    typeof ramp[0] !== 'string' ||
    !/^#[0-9a-f]{6}$/i.test(ramp[0])
  )
    throw spriteSyntaxError(
      'sprite.contract',
      path,
      'profile and one base colour',
      String(material.id),
    );
  const parts = profile.split('.');
  const alias = parts.length === 2 ? parts[0] : undefined;
  const owner = alias ? graph.spriteLookups.get(path)!.importTargets.get(alias) : path;
  const design = owner && graph.units.get(owner)?.typedDesigns.get(parts.at(-1)!);
  if (!design || design.schema !== 'ramp_profile' || parts.length > 2)
    throw spriteSyntaxError('sprite.contract', path, 'local or imported ramp_profile', profile);
  if (alias) recordImportUse(graph.usedImports, path, alias);
  return { ...fields, ramp: expandRampFive(rampFromProfile(ramp[0], design.value)) };
};

const buildRawSpriteDocument = (graph: SpriteGraph) => {
  const { entry } = graph;
  const { item: baseItem } = graph.units.get(entry)!;
  if (!baseItem) throw new Error('Entry must declare sprite');
  const { selected, resolve } = spriteBindings(graph);
  const item = resolve(entry, baseItem, true);
  const parts: Record<string, unknown>[] = [];
  for (const id of selected.parts) {
    const { part, owner } = graph.parts.get(id)!;
    parts.push({ ...resolve(owner, part, true), id });
  }
  // Imports used only in a sibling export still belong to this module.
  for (const [id, { part, owner }] of graph.parts)
    if (!selected.parts.has(id)) resolve(owner, part, false);
  const resources: Record<SpriteDeclKind, Record<string, unknown>[]> = {
    masks: [],
    materials: [],
    finishes: [],
  };
  for (const p of graph.units.keys()) {
    const exp = graph.spriteLookups.get(p)!.exported;
    for (const kind of ['masks', 'materials', 'finishes'] as const) {
      for (const item of exp[kind]) {
        // Resolve references for module-wide import hygiene, but only materialize used resources.
        const resolved = resolveSpriteDesigns(graph, p, item) as Record<string, unknown>;
        const resource = kind === 'materials' ? resolveMaterialRamp(graph, p, resolved) : resolved;
        if (selected[kind].has(item.id)) resources[kind].push(resource);
      }
    }
  }
  checkSpriteHygiene(graph);
  return { ...resources, parts, item };
};

export const compileWorkspaceSprite = (
  files: FilesByPath,
  path: string,
  cache: SpriteWorkspaceCache,
) => {
  const { spriteProducts } = cache;
  const readSource = (filePath: string) => files.get(filePath)?.source;
  const cached = readProvenanceEntry<
    NonNullable<ReturnType<typeof spriteProducts.get>>,
    ReadonlyMap<string, string | undefined>
  >(spriteProducts, path, (sources) => sourcesMatch(sources, readSource));
  if (cached.hit) return { result: cached.value.result, paths: cached.value.paths };
  const units = new Map<string, SpriteSourceUnit>();
  try {
    const graph = resolveSpriteGraph(files, path, cache, units);
    const raw = buildRawSpriteDocument(graph);
    const paths = [...units.keys()].sort();
    const result = compileSpriteDocument(raw, path);
    if (result.ok) {
      const sources = new Map<string, string | undefined>(paths.map((p) => [p, readSource(p)]));
      writeProvenanceEntry(spriteProducts, path, { result, paths }, sources);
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

const spriteBindings = (graph: SpriteGraph) => {
  const selected = {
    masks: new Set<unknown>(),
    materials: new Set<unknown>(),
    finishes: new Set<unknown>(),
    parts: new Set<string>(),
  };
  const bind = (
    path: string,
    record: Record<string, unknown>,
    used: boolean,
  ): Record<string, unknown> => {
    const out = { ...record };
    for (const [field, kind] of [
      ['mask', 'masks'],
      ['material', 'materials'],
      ['finish', 'finishes'],
      ['use', 'parts'],
    ] as const) {
      if (!(field in record)) continue;
      try {
        const id = resolveSpriteRef(graph, path, record[field], kind);
        out[field] = id;
        if (used) selected[kind].add(id);
      } catch (error) {
        throw new SpriteInputError({
          code: 'sprite.resolve',
          file: path,
          ...keySourceSpan(record, field),
          expected: 'declared ' + kind,
          actual: String(record[field]),
          hint: String(error),
        });
      }
    }
    for (const key of ['layers', 'overrides', 'frames']) {
      const list = record[key];
      if (Array.isArray(list)) out[key] = list.map((child) => bind(path, child, used));
    }
    return out;
  };
  const resolve = (path: string, raw: unknown, used: boolean) =>
    bind(path, resolveSpriteDesigns(graph, path, raw) as Record<string, unknown>, used);

  return { selected, resolve };
};
