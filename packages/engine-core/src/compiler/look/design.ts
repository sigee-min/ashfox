import {
  LOOK_DESIGN_FIELDS,
  readLookNumber,
  readLookColorHex,
} from '../../project/directory/lookDecl';
import {
  LOOK_ANCHOR_STAGES,
  type LookAnchorStage,
  type LookRgb8,
} from '../../../../../packages/library/sdk/spec/look';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { assertClosedChoice } from '../../project/program/syntax/blockLowering';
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

const checkLookField = (
  name: string,
  expr: AshfoxExpr,
  designName: string,
  file: string,
  colors: Map<string, string>,
  numbers: Map<string, number>,
): void => {
  const kind = LOOK_DESIGN_FIELDS[name as keyof typeof LOOK_DESIGN_FIELDS];
  if (!Object.hasOwn(LOOK_DESIGN_FIELDS, name)) {
    failWorld(
      file,
      expr.span,
      `look design field (${Object.keys(LOOK_DESIGN_FIELDS).join(', ')})`,
      name,
    );
  }
  const label = `${designName}.${name}`;
  if (kind === 'color') {
    colors.set(name, readLookColorHex(expr, file, failWorld));
    return;
  }
  if (kind === 'text') {
    if (expr.kind !== 'string')
      failWorld(file, expr.span, `${label} as a literal ${kind}`, expr.kind);
    return;
  }
  numbers.set(name, readLookNumber(expr, kind, label, file, failWorld));
};

const checkLookFields = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  designName: string,
  file: string,
  fail: LookDesignFail,
) => {
  const numbers = new Map<string, number>();
  const colors = new Map<string, string>();
  for (const [name, expr] of fields) checkLookField(name, expr, designName, file, colors, numbers);
  for (const name of Object.keys(LOOK_DESIGN_FIELDS)) {
    if (!fields.has(name)) fail(`${designName}.${name}`, 'missing');
  }
  return { colors, numbers };
};

type Graph = ReturnType<typeof evaluateLookGraph>;

const unchanged = (graph: Graph, root: string, source: string, read: ReadSource): boolean => {
  for (const [path, previous] of graph.sources) {
    if (previous !== (path === root ? source : read(path))) return false;
  }
  return true;
};

/** Reuse only a fully checked closure. Selection and overrides belong to each caller. */
export const createLookDesignReader = (resolve = resolveImportPath) => {
  const modules = new Map<string, Graph>();
  const readDesign = (
    source: string,
    modulePath: string,
    designName: string,
    fail: LookDesignFail,
    read: ReadSource = () => undefined,
  ) => {
    let entry = modules.get(modulePath);
    if (!entry || !unchanged(entry, modulePath, source, read)) {
      entry = evaluateLookGraph(modulePath, source, read, resolve, fail);
      modules.set(modulePath, entry);
    }
    return { ...selectLookDesign(entry.designs, modulePath, designName, fail), paths: entry.paths };
  };
  return Object.freeze(Object.assign(readDesign, { resolve }));
};

const selectLookDesign = (
  designs: Graph['designs'],
  modulePath: string,
  designName: string,
  fail: LookDesignFail,
): LookDesignValues => {
  const fields = designs.get(designName);
  if (!fields) return fail(`exported look design in ${modulePath}`, designName);
  const { colors, numbers } = checkLookFields(fields, designName, modulePath, fail);
  const hex = (name: string): string => {
    const value = colors.get(name);
    if (!value) throw new Error(`Unknown look color field ${name}`);
    return value;
  };
  const anchor = fields.get('anchor_stage');
  if (anchor?.kind !== 'string') throw new Error('Unknown look anchor stage');
  return {
    hex,
    rgb8: (name) => hexRgb8(hex(name)),
    num: (name) => {
      const value = numbers.get(name);
      if (value === undefined) throw new Error(`Unknown look number field ${name}`);
      return value;
    },
    anchorStage: assertClosedChoice(
      anchor.value,
      LOOK_ANCHOR_STAGES,
      modulePath,
      anchor.span,
      `${designName}.anchor_stage`,
      failWorld,
    ),
  };
};
