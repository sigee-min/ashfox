/**
 * Owner: #3715 (the one reader of world pack modules).
 * Guarantees: shared token stream and block parser; no file, layout, or compiler access; ports
 * come only from solved door openings; a complete immutable pack or diagnostics with spans.
 */
import { deepFreeze } from '../../../immutable';
import { bindLookBlock, parseLookBlock } from '../../directory/lookDecl';
import type { AshfoxExpr, AshfoxImportStmt, AshfoxNamedBlock } from '../../program/syntax/blockAst';
import { parseAshfoxTokens } from '../../program/syntax/blockParser';
import { lexProgramSource, programTopKind, type ProgramToken } from '../../program/syntax/lex';
import type { SourceSpan } from '../../source/contract';
import { sourceFailures } from '../../source/failure';
import { resolveImportPath } from '../../stdlib/resolve';
import { WORLD_PACK_KINDS, WORLD_PACK_TABLE } from './packSchema';
import {
  consume,
  createDiagSink,
  current,
  expectIdentifier,
  expectSymbol,
  hintClosest,
  isSymbol,
  joinSpans,
  parseFields,
  readRef,
  skipStatement,
  type Cursor,
} from './parse';
import { resolvePackFields } from './resolve';
import type {
  CardinalDir,
  DiagSink,
  ParsedWorldField,
  ParsedWorldNumber,
  ParsedWorldRef,
  WorldActorBehaviour,
  WorldBlockRef,
  WorldExteriorPort,
  WorldIntentDiagnostic,
  WorldPack,
  WorldPackContent,
  WorldPackExport,
  WorldPackKind,
  WorldSolvedStructure,
  WorldTerrainPreset,
} from './types';

export interface WorldPackHost<G extends WorldSolvedStructure> {
  /** Source of a logical path, or undefined; the caller supplies the closure. */
  readonly read: (path: string) => string | undefined;
  /** Evaluates a structure file to its voxel grid; compiler code supplies it. */
  readonly solveStructure: (path: string) => G;
}

export interface WorldPackReadResult<G extends WorldSolvedStructure> {
  readonly pack: WorldPack<G> | null;
  readonly diagnostics: readonly WorldIntentDiagnostic[];
}

interface ParsedBlock {
  readonly name: string;
  readonly fields: Readonly<Record<string, ParsedWorldField>>;
  readonly span: SourceSpan;
}

/** The exports with a body of their own, and the one child block each body holds. */
const CHILD_BLOCKS: Readonly<Record<string, 'landform' | 'layer'>> = deepFreeze({
  terrain: 'landform',
  surface: 'layer',
});

interface ParsedBody extends ParsedBlock {
  readonly children: readonly ParsedBlock[];
}

/** An export that only this reader parses: a body, a file target, or a forwarded export. */
interface OwnExport {
  readonly kind: ProgramToken;
  readonly name: string;
  readonly span: SourceSpan;
  readonly file?: string;
  readonly ref?: string;
  readonly body?: ParsedBody;
}

const OUTWARD: Readonly<Record<string, CardinalDir>> = deepFreeze({
  north: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 },
  east: { dx: 1, dz: 0 },
  west: { dx: -1, dz: 0 },
});

const doorPorts = ({ openings }: WorldSolvedStructure): WorldExteriorPort[] =>
  openings
    .filter((opening) => opening.kind === 'door')
    .map(({ room, wall, from, to, connectsRooms }, index) => {
      const outward = OUTWARD[wall]!;
      // The width runs along (-dz, dx), so the cell is the end where that run starts.
      const x = outward.dz > 0 ? to[0] : from[0];
      const z = outward.dx < 0 ? to[2] : from[2];
      return {
        id: `${room}_${wall}_door_${index}`,
        cell: [x, from[1] * 2, z],
        outward,
        widthBlocks: Math.max(to[0] - from[0], to[2] - from[2]) + 1,
        heightTicks: (to[1] - from[1] + 1) * 2,
        exterior: !connectsRooms,
      };
    });

const startsOwnExport = (tokens: readonly ProgramToken[], at: number): boolean =>
  tokens[at]!.value === 'export' &&
  tokens[at + 1]?.kind === 'identifier' &&
  tokens[at + 2]?.kind === 'identifier' &&
  (tokens[at + 3]?.value === '=' || Object.hasOwn(CHILD_BLOCKS, tokens[at + 1]!.value));

const readBody = (cursor: Cursor, kind: string, name: string, start: SourceSpan): ParsedBody => {
  const word = CHILD_BLOCKS[kind]!;
  const children: ParsedBlock[] = [];
  const names = new Set<string>();
  const table = WORLD_PACK_TABLE[kind as 'terrain' | 'surface'];
  const { fields, close } = parseFields(cursor, table, kind, name, (key) => {
    const child = key.value === word && expectIdentifier(cursor, `a ${word} name`);
    if (!child || !expectSymbol(cursor, '{', `Open the ${word} with "{".`)) {
      const msg = `Export "${name}" holds only fields and ${word} blocks, not "${key.value}".`;
      cursor.fail('world.unknown-block', msg, key.span, `Write ${word} <name> { ... }.`);
      return skipStatement(cursor);
    }
    const body = parseFields(cursor, WORLD_PACK_TABLE[word], word, child.value);
    const span = joinSpans(key.span, body.close?.span ?? child.span);
    if (names.has(child.value)) {
      const msg = `Export "${name}" names ${word} "${child.value}" twice.`;
      cursor.fail('world.duplicate-block', msg, span, `Give each ${word} its own name.`);
    }
    names.add(child.value);
    children.push({ name: child.value, fields: body.fields, span });
  });
  return { name, fields, children, span: joinSpans(start, close?.span ?? start) };
};

const readOwnExport = (cursor: Cursor): OwnExport | null => {
  const start = consume(cursor).span;
  const kind = consume(cursor);
  const name = consume(cursor).value;
  if (Object.hasOwn(CHILD_BLOCKS, kind.value) && isSymbol(cursor, '{')) {
    consume(cursor);
    const body = readBody(cursor, kind.value, name, start);
    return { kind, name, span: body.span, body };
  }
  if (!expectSymbol(cursor, '=', `Write export ${kind.value} ${name} = <target>;.`)) {
    skipStatement(cursor);
    return null;
  }
  const file = current(cursor).kind === 'string' ? consume(cursor).value : undefined;
  const ref = file === undefined ? readRef(cursor) : null;
  const end = expectSymbol(cursor, ';', `End export "${name}" with ";".`);
  if (!end || (file === undefined && !ref)) {
    skipStatement(cursor);
    return null;
  }
  const span = joinSpans(start, end.span);
  return { kind, name, span, file, ref: ref?.parts.join('.') };
};

/** Takes the reader's own exports out of the module body; the block parser reads the rest. */
const splitExports = (cursor: Cursor) => {
  const own: OwnExport[] = [];
  const rest: ProgramToken[] = [];
  let depth = 0;
  while (cursor.index < cursor.tokens.length) {
    if (depth === 1 && startsOwnExport(cursor.tokens, cursor.index)) {
      const entry = readOwnExport(cursor);
      if (entry) own.push(entry);
      continue;
    }
    const token = cursor.tokens[cursor.index]!;
    cursor.index += 1;
    if (token.kind === 'symbol' && token.value === '{') depth += 1;
    if (token.kind === 'symbol' && token.value === '}') depth -= 1;
    rest.push(token);
  }
  return { own, rest };
};

/** Reads one source: this reader's own exports, and everything else through the block parser. */
const parseModule = (
  source: string,
  path: string,
  diags: WorldIntentDiagnostic[],
  fail: DiagSink,
) => {
  const before = diags.length;
  const lex = lexProgramSource(source);
  for (const d of lex.diagnostics)
    fail(d.code, d.message, d.span, d.hint ?? 'Fix the lexer error.');
  if (diags.length > before) return null;
  const { own, rest } = splitExports({ tokens: lex.tokens, diags, fail, index: 0 });
  if (diags.length > before) return null;
  const parsed = parseAshfoxTokens(rest, source, path);
  diags.push(...parsed.diagnostics.map((d) => ({ ...d, path })));
  const top = parsed.file?.top;
  return top ? { own, top } : null;
};

interface ReadState<G extends WorldSolvedStructure> {
  readonly path: string;
  readonly module: string;
  readonly host: WorldPackHost<G>;
  readonly imports: Record<string, string>;
  readonly specifiers: Pick<AshfoxImportStmt, 'alias' | 'path'>[];
  readonly exports: { readonly entry: WorldPackExport; readonly offset: number }[];
  readonly content: Record<string, WorldPackContent<G>>;
  readonly names: Set<string>;
  readonly diags: WorldIntentDiagnostic[];
  readonly fail: DiagSink;
}

const addExport = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  kind: WorldPackKind,
  name: string,
  span: SourceSpan,
  content: WorldPackContent<G> | null,
  extra?: Pick<WorldPackExport, 'ref' | 'ports' | 'flightClearance'>,
) => {
  if (state.names.has(name)) {
    const msg = `Pack "${state.path}" exports "${name}" more than once.`;
    state.fail('world.pack-ambiguous-export', msg, span, `Keep one export named "${name}".`);
    return;
  }
  state.names.add(name);
  const entry = { kind, name, id: `${state.module}.${name}`, ...extra };
  state.exports.push({ entry, offset: span.start.offset });
  if (content) state.content[name] = content;
};

/** Resolves a file target and checks its top kind. */
const readTarget = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  specifier: string,
  kinds: readonly string[],
  span: SourceSpan,
): string | null => {
  const target = resolveImportPath(state.path, specifier);
  const source = target === null ? undefined : state.host.read(target);
  if (target === null || source === undefined) {
    const msg = `Pack "${state.path}" names "${specifier}", which is not a loaded source.`;
    state.fail('world.pack-missing', msg, span, 'Use a relative .ashfox path or a std module.');
    return null;
  }
  const top = programTopKind(source);
  if (top !== undefined && kinds.includes(top)) return target;
  const msg = `"${specifier}" is a ${top ?? 'broken'} file; this export needs ${kinds.join(' or ')}.`;
  state.fail('world.pack-wrong-target', msg, span, `Name a ${kinds.join(' or ')} file.`);
  return null;
};

const solve = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  target: string,
  span: SourceSpan,
): G | null => {
  try {
    return state.host.solveStructure(target);
  } catch (error) {
    const failures = sourceFailures(error);
    if (!failures) throw error;
    for (const failure of failures) {
      const line = failure.location ? `:${failure.location.line}` : '';
      const msg = `Structure "${target}${line}" does not solve: ${failure.message}`;
      state.fail(failure.code, msg, span, failure.hint ?? 'Fix the structure file.');
    }
    return null;
  }
};

const readTableFields = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  table: keyof typeof WORLD_PACK_TABLE,
  { fields, span }: Pick<ParsedBlock, 'fields' | 'span'>,
) => resolvePackFields(WORLD_PACK_TABLE[table], table, fields, span, state.diags, state.fail);

const terrainPreset = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  body: ParsedBody,
): WorldTerrainPreset => {
  const ground = readTableFields(state, 'terrain', body);
  return {
    seaLevelMeters: ground.sea,
    baseElevationMeters: ground.base,
    reliefMeters: ground.relief,
    maxBuildSlopeTicks: ground.max_slope,
    landforms: body.children.map((block) => {
      const form = readTableFields(state, 'landform', block);
      const at = (form.at ?? []) as readonly number[];
      return {
        kind: form.kind,
        xMeters: at[0],
        zMeters: at[1],
        radiusMeters: form.radius,
        deltaMeters: form.delta,
      };
    }),
  } as WorldTerrainPreset;
};

/** A layer names a surface or a full-cube block design of an imported module. */
const readBlockRef = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  { parts, span }: ParsedWorldRef,
): WorldBlockRef | null => {
  const written = parts.join('.');
  const path = parts.length === 2 ? state.imports[parts[0]!] : undefined;
  if (path === undefined) {
    const msg = `"${written}" is not written as alias.name of an import.`;
    state.fail('world.unknown-pack', msg, span, 'Add import "./blocks.ashfox" as blocks;.');
    return null;
  }
  const source = state.host.read(path);
  if (source === undefined) {
    const msg = `"${written}" names "${path}", which is not a loaded source.`;
    state.fail('world.pack-missing', msg, span, `Load "${path}" or fix the import path.`);
    return null;
  }
  const opened = parseModule(source, path, state.diags, createDiagSink(path, state.diags));
  if (!opened) return null;
  const name = parts[1]!;
  for (const stmt of opened.top.block.statements) {
    if (stmt.kind !== 'export' || stmt.declaration.name !== name) continue;
    const design = stmt.declaration.typedDesign;
    if (design?.schema === 'surface') return { path, name, schema: design.schema };
    if (design?.schema !== 'block') continue;
    if (design.value.form === 'full') return { path, name, schema: design.schema };
    const msg = `"${written}" is a ${design.value.form} block, and paving takes whole cubes.`;
    state.fail('world.wrong-export-kind', msg, span, 'Name a form = full block or a surface.');
    return null;
  }
  const msg = `"${path}" has no block or surface design "${name}".`;
  state.fail('world.pack-missing-export', msg, span, `Export design ${name} : block there.`);
  return null;
};

const addSurface = <G extends WorldSolvedStructure>(state: ReadState<G>, body: ParsedBody) => {
  const layers = body.children.flatMap((child) => {
    const layer = readTableFields(state, 'layer', child);
    const ref = layer.block as ParsedWorldRef | undefined;
    const block = ref && readBlockRef(state, ref);
    if (!block) return [];
    const weight = layer.weight as number;
    return [{ name: child.name, block, weight, edge: (layer.edge ?? weight) as number }];
  });
  if (body.children.length === 0) {
    const msg = `Surface "${body.name}" has no layer.`;
    const hint = 'Add layer <name> { block = alias.name; weight = 1; }.';
    state.fail('world.empty-surface', msg, body.span, hint);
  }
  for (const share of ['weight', 'edge'] as const) {
    if (layers.length === 0 || layers.some((layer) => layer[share] > 0)) continue;
    const msg = `Surface "${body.name}" has ${share} 0 on every layer.`;
    state.fail('world.empty-share', msg, body.span, `Give one layer ${share} above 0.`);
  }
  const patchBlocks = readTableFields(state, 'surface', body).patch as number;
  const sources = [...new Set([state.path, ...layers.map((layer) => layer.block.path)])];
  const content = { kind: 'surface' as const, sources, patchBlocks, layers };
  addExport(state, 'surface', body.name, body.span, content);
};

const readOwn = <G extends WorldSolvedStructure>(state: ReadState<G>, own: OwnExport) => {
  const { name, span, file, ref, body } = own;
  if (!Object.hasOwn(WORLD_PACK_KINDS, own.kind.value)) {
    const msg = `A pack has no export kind "${own.kind.value}".`;
    const hint = hintClosest(own.kind.value, Object.keys(WORLD_PACK_KINDS));
    state.fail('world.unknown-kind', msg, own.kind.span, hint);
    return;
  }
  const kind = own.kind.value as WorldPackKind;
  const rule = WORLD_PACK_KINDS[kind];
  if (body && kind === 'surface') {
    addSurface(state, body);
  } else if (body) {
    const preset = terrainPreset(state, body);
    addExport(state, kind, name, span, { kind: 'terrain', sources: [state.path], preset });
  } else if (ref !== undefined) {
    addExport(state, kind, name, span, null, { ref });
  } else if (!rule.files) {
    const msg = `A ${kind} export cannot name a file.`;
    state.fail('world.invalid-export', msg, span, `Write ${rule.forms[0]}`);
  } else {
    const target = readTarget(state, file!, rule.files, span);
    if (!target) return;
    const sources = [target];
    if (kind !== 'structure') {
      addExport(state, kind, name, span, { kind: kind as 'prop' | 'actor', sources });
      return;
    }
    const grid = solve(state, target, span);
    if (grid) {
      const ports = doorPorts(grid);
      addExport(state, kind, name, span, { kind, sources, grid }, { ports });
    }
  }
};

/** An actor design flies when it states a positive length; anything else written there fails. */
const readFlight = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  { value }: WorldActorBehaviour,
  span: SourceSpan,
): ParsedWorldNumber | null | undefined => {
  const expr = value.flight_clearance as AshfoxExpr | undefined;
  if (expr === undefined) return undefined;
  if (expr.kind === 'number' && (expr.unit === 'block' || expr.unit === 'metre')) {
    const { numerator, denominator, unit, rawUnit } = expr;
    if (numerator * denominator > 0n)
      return { kind: 'number', numerator, denominator, unit, rawUnit, span: expr.span };
  }
  const msg = 'flight_clearance takes one positive length in b or m.';
  state.fail('world.invalid-flight-clearance', msg, expr.span ?? span, 'Write 4b or 4m.');
  return null;
};

/** `export look` and the `export design` blocks that are world exports; others are not ours. */
const readBlockExport = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  block: AshfoxNamedBlock,
) => {
  const { blockKind, name, span, typedDesign } = block;
  if (name === null) return;
  const sources = [state.path];
  if (blockKind === 'look') {
    const parsed = parseLookBlock(block, state.path);
    const look = bindLookBlock(parsed, state.specifiers, span, state.path);
    addExport(state, 'look', name, span, { kind: 'look', sources, look });
    return;
  }
  if (Object.hasOwn(WORLD_PACK_KINDS, blockKind)) {
    const msg = `Export "${name}" of kind ${blockKind} is not written as a block.`;
    const rule = WORLD_PACK_KINDS[blockKind as WorldPackKind];
    state.fail('world.invalid-export', msg, span, `Write ${rule.forms[0]}`);
    return;
  }
  if (blockKind !== 'design' || !typedDesign) return;
  const kind = (Object.keys(WORLD_PACK_KINDS) as WorldPackKind[]).find((entry) =>
    WORLD_PACK_KINDS[entry].designs?.includes(typedDesign.schema),
  );
  if (kind === 'audio') {
    addExport(state, kind, name, span, { kind, sources });
  } else if (kind === 'surface') {
    // A surface design alone is a plain pavement: the same record with one layer.
    const block = { path: state.path, name, schema: 'surface' as const };
    const layers = [{ name, block, weight: 1, edge: 1 }];
    const patch = readTableFields(state, 'surface', { fields: {}, span }).patch as number;
    addExport(state, kind, name, span, { kind, sources, patchBlocks: patch, layers });
  } else if (kind === 'actor') {
    const behaviour = typedDesign as WorldActorBehaviour;
    const alias = behaviour.value.model;
    const specifier = state.specifiers.find((entry) => entry.alias === alias)?.path;
    if (specifier === undefined) {
      const msg = `Design "${name}" names model "${alias}", which this module does not import.`;
      const hint = `Add import "./${alias}.ashfox" as ${alias};.`;
      state.fail('world.pack-missing', msg, span, hint);
      return;
    }
    const target = readTarget(state, specifier, WORLD_PACK_KINDS.actor.files!, span);
    if (!target) return;
    const flightClearance = readFlight(state, behaviour, span);
    if (flightClearance === null) return;
    const content = { kind, sources: [target, state.path], behaviour };
    addExport(state, kind, name, span, content, flightClearance && { flightClearance });
  }
};

/** Reads one pack module. Forwarded exports name packs that the caller reads the same way. */
export const readWorldPack = <G extends WorldSolvedStructure>(
  source: string,
  path: string,
  host: WorldPackHost<G>,
): WorldPackReadResult<G> => {
  const diags: WorldIntentDiagnostic[] = [];
  const fail = createDiagSink(path, diags);
  const failed = () => deepFreeze({ pack: null, diagnostics: diags });
  const opened = parseModule(source, path, diags, fail);
  if (!opened) return failed();
  const { own, top } = opened;
  if (top.kind !== 'module') {
    const msg = `A pack is a module, but "${path}" declares a ${top.kind}.`;
    fail('world.invalid-pack', msg, top.span, 'Write ashfox 1 module <name> { ... }.');
    return failed();
  }
  const state: ReadState<G> = {
    path,
    module: top.name,
    host,
    imports: {},
    specifiers: [],
    exports: [],
    content: {},
    names: new Set(),
    diags,
    fail,
  };
  for (const stmt of top.block.statements) {
    if (stmt.kind !== 'import') continue;
    const target = resolveImportPath(path, stmt.path);
    if (target === null) {
      const msg = `Import "${stmt.path}" is not a relative .ashfox path or a std module.`;
      fail('world.invalid-import', msg, stmt.pathSpan, 'Import a std module or a relative file.');
      continue;
    }
    state.imports[stmt.alias] = target;
    state.specifiers.push({ alias: stmt.alias, path: stmt.path });
  }
  for (const entry of own) readOwn(state, entry);
  for (const stmt of top.block.statements) {
    if (stmt.kind !== 'export') continue;
    try {
      readBlockExport(state, stmt.declaration);
    } catch (error) {
      const failures = sourceFailures(error);
      if (!failures) throw error;
      for (const failure of failures) {
        const span = failure.location?.span ?? stmt.span;
        fail(failure.code, failure.message, span, failure.hint ?? 'Fix this export.');
      }
    }
  }
  if (diags.length > 0) return failed();
  const exports = state.exports.sort((a, b) => a.offset - b.offset).map(({ entry }) => entry);
  const module = { path, imports: state.imports, exports };
  return deepFreeze({ pack: { module, content: state.content }, diagnostics: diags });
};
