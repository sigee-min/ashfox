import type { RecordModuleCache } from '../../project/stdlib/records';
import type { FieldType } from '@ashfox/internal-contracts';
import type { LookRgb8, LookAnchorStage } from '../../../../../packages/library/sdk/spec/look';
import type { RecordEntry } from '../../project/stdlib/records';
import { readDeclaration } from '@ashfox/internal-contracts';
import { presetSchemas } from '../../project/world/presetSchema';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { evaluateLookGraph, type LookDesignFail, type ReadSource } from './graph';
import { failWorld } from '../../project/world/parseSpec';

/** Typed accessors over one evaluated look design. */
export interface LookDesignValues {
  readonly hex: (name: string) => string;
  readonly rgb8: (name: string) => LookRgb8;
  readonly num: (name: string) => number;
  readonly anchorStage: LookAnchorStage;
}

const hexRgb8 = (hex: string): LookRgb8 => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

type Graph = ReturnType<typeof evaluateLookGraph>;

const unchanged = (graph: Graph, root: string, source: string, read: ReadSource): boolean => {
  for (const [path, previous] of graph.sources) {
    if (previous !== (path === root ? source : read(path))) return false;
  }
  return true;
};

/** Reuse only a fully checked closure. Selection and overrides belong to each caller. */
export const createLookDesignReader = (resolve = resolveImportPath, cache?: RecordModuleCache) => {
  const modules = new Map<string, Graph>();
  const readDesign = (
    source: string,
    modulePath: string,
    designName: string | undefined,
    fail: LookDesignFail,
    read: ReadSource = () => undefined,
  ) => {
    let entry = modules.get(modulePath);
    if (!entry || !unchanged(entry, modulePath, source, read)) {
      entry = evaluateLookGraph(modulePath, source, read, resolve, fail, cache);
      modules.set(modulePath, entry);
    }
    if (designName === undefined) {
      const defaults = entry.records.all('look_preset').filter((row) => row.value.implicit);
      if (defaults.length !== 1)
        return fail('one implicit standard look preset', String(defaults.length));
      designName = defaults[0]!.id;
    }
    return {
      ...selectLookDesign(entry, modulePath, designName, fail),
      designName,
      paths: entry.paths,
    };
  };
  return Object.freeze(Object.assign(readDesign, { resolve }));
};

const selectLookDesign = (
  graph: Graph,
  file: string,
  id: string,
  fail: LookDesignFail,
): LookDesignValues => {
  if (!graph.designs.has(id) && !graph.records.all('look_preset').some((row) => row.id === id)) {
    const ids = graph.records.all('look_preset').map((row) => row.id);
    return fail('exported look preset', id, [...ids, ...graph.designs.keys()]);
  }
  const value = graph.designs.has(id)
    ? evaluatedLook(graph, file, id, fail)
    : graph.records.get('look_preset', { file, id }).value;
  const fields: Readonly<Record<string, number | string | boolean>> = value;
  const hex = (name: string) => String(fields[name]).toLowerCase();
  return {
    hex,
    rgb8: (name) => hexRgb8(hex(name)),
    num: (name) => Number(fields[name]),
    anchorStage: value.anchor_stage,
  };
};

function expectedField(name: string, type: FieldType, unit?: string) {
  if (type.kind !== 'number') return name + ' ' + type.kind;
  if (unit && unit !== 'plain' && unit !== type.unit) return name + ' unit ' + type.unit;
  if (type.min !== undefined)
    return (
      name +
      (type.max === undefined ? ' >= ' + type.min : ' in [' + type.min + ', ' + type.max + ']')
    );
  return name + ' finite number';
}

function evaluatedLook(graph: Graph, file: string, id: string, fail: LookDesignFail) {
  const fields = graph.designs.get(id)!;
  const entries = Array.from(fields, ([key, expr]) => ({
    key,
    span: expr.span,
    value:
      key === 'anchor_stage' && expr.kind === 'string' ? { ...expr, kind: 'path' as const } : expr,
  }));
  const span = entries[0]?.span ?? {
    start: { offset: 0, line: 1, column: 1 },
    end: { offset: 0, line: 1, column: 1 },
  };
  const result = readDeclaration(
    'look_preset',
    { entries, span },
    { schemas: presetSchemas, imports: new Set<string>() },
  );
  const diagnostic = result.diagnostics[0];
  if (diagnostic) {
    const key = diagnostic.actual?.replace(/^missing /, '');
    if (key && diagnostic.actual === 'missing ' + key) return fail(id + '.' + key, 'missing');
    const entry = entries.find((e) => e.span.start.offset === diagnostic.span.start.offset);
    const schema: Record<string, { type: FieldType }> = presetSchemas.look_preset.fields;
    const field = entry && schema[entry.key];
    const unit = entry?.value.kind === 'number' ? entry.value.unit : undefined;
    return failWorld(
      file,
      diagnostic.span,
      field && entry ? expectedField(id + '.' + entry.key, field.type, unit) : diagnostic.message,
      diagnostic.actual ?? 'invalid look',
    );
  }
  return result.value as RecordEntry<'look_preset'>['value'];
}
