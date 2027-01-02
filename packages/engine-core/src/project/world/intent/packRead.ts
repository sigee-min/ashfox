/**
 * Owner: #3715 (the one reader of world pack modules).
 * Guarantees: shared token stream and block parser; no file, layout, or compiler access; ports
 * come only from solved door openings; a complete immutable pack or diagnostics with spans.
 */
import { deepFreeze } from '../../../immutable';
import { bindLookBlock, parseLookBlock } from '../../directory/lookDecl';
import type { AshfoxExpr, AshfoxImportStmt, AshfoxNamedBlock } from '../../program/syntax/blockAst';
import { parseAshfoxTokens } from '../../program/syntax/blockParser';
import {
  lexProgramSource,
  programTopKind,
  type ProgramToken,
  startsForwardExport,
} from '../../program/syntax/lex';
import type { SourceSpan } from '../../source/contract';
import { sourceFailures } from '../../source/failure';
import { resolveImportPath } from '../../stdlib/resolve';
import { WORLD_PACK_BODIES, WORLD_PACK_KINDS, WORLD_PACK_TABLE } from './packSchema';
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
  parseDistrict,
  parseTerrainSource,
  readRef,
  skipStatement,
  type Cursor,
  type ParsedWorldBlock,
} from './parse';
import { resolvePackFields } from './resolve';
import type {
  CardinalDir,
  DiagSink,
  WorldAmbienceRule,
  ParsedWorldNumber,
  ParsedWorldRef,
  WorldActorBehaviour,
  WorldContentRef,
  WorldDecoration,
  WorldExteriorPort,
  WorldFieldSpec,
  WorldGround,
  WorldIntentDiagnostic,
  WorldPack,
  WorldPackContent,
  WorldPackExport,
  WorldPackKind,
  WorldSolvedStructure,
  WorldTerrainPreset,
  WorldThreshold,
} from './types';

interface WorldPackHost<G extends WorldSolvedStructure> {
  readonly resolve?: typeof resolveImportPath;
  readonly modules?: WorldPackModules;
  /** Source of a logical path, or undefined; the caller supplies the closure. */
  readonly read: (path: string) => string | undefined;
  /** Evaluates a structure file to its voxel grid; compiler code supplies it. */
  readonly solveStructure: (path: string) => G;
}

interface WorldPackReadResult<G extends WorldSolvedStructure> {
  readonly pack: WorldPack<G> | null;
  readonly diagnostics: readonly WorldIntentDiagnostic[];
}

type ParsedBlock = Pick<ParsedWorldBlock, 'name' | 'fields' | 'span'>;

type Bodies = typeof WORLD_PACK_BODIES;
type ChildWord = { [K in keyof Bodies]: keyof Bodies[K] }[keyof Bodies];

type BlockCount = 'any' | 'some' | 'one' | 'optional';
/** The exports that may open a body, and the blocks each holds. */
const BODIES: Readonly<Record<string, Readonly<Partial<Record<ChildWord, BlockCount>>>>> =
  WORLD_PACK_BODIES;
const isNamed = (many: BlockCount | undefined) => many === 'any' || many === 'some';
const isNeeded = (many: BlockCount) => many === 'one' || many === 'some';

interface ParsedChild extends ParsedBlock {
  readonly word: ChildWord;
}

interface ParsedBody extends ParsedBlock {
  readonly children: readonly ParsedChild[];
}

/** An export that only this reader parses: a body, a file target, or a forwarded export. */
interface OwnExport {
  readonly kind: ProgramToken;
  readonly name: string;
  readonly span: SourceSpan;
  readonly file?: string;
  readonly ref?: string;
  readonly body?: ParsedBody;
  readonly district?: WorldPackExport['district'];
  readonly terrain?: WorldPackExport['terrain'];
}

export const OUTWARD: Readonly<Record<string, CardinalDir>> = deepFreeze({
  north: { dx: 0, dz: -1 },
  south: { dx: 0, dz: 1 },
  east: { dx: 1, dz: 0 },
  west: { dx: -1, dz: 0 },
});

const doorPorts = ({ openings }: WorldSolvedStructure): WorldExteriorPort[] => {
  return openings
    .filter((opening) => opening.kind === 'door')
    .map<WorldExteriorPort>(({ room, wall, side, from, to, connectsRooms }, index) => {
      const outward = OUTWARD[side]!;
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
};

/** "export surface name : type" is a design of an asset module, not an export of a pack. */
const startsOwnExport = (tokens: readonly ProgramToken[], at: number): boolean =>
  startsForwardExport(tokens, at) ||
  (tokens[at]!.value === 'export' &&
    tokens[at + 2]?.kind === 'identifier' &&
    tokens[at + 3]?.value !== ':' &&
    Object.hasOwn(BODIES, tokens[at + 1]!.value));

const readBody = (cursor: Cursor, kind: string, name: string, start: SourceSpan): ParsedBody => {
  const words = BODIES[kind] ?? {};
  const children: ParsedChild[] = [];
  const labels = new Set<string>();
  const table = WORLD_PACK_TABLE[kind as keyof typeof WORLD_PACK_TABLE];
  const { fields, close } = parseFields(cursor, table, kind, name, (key) => {
    const word = key.value as ChildWord;
    const many = Object.hasOwn(words, word) ? words[word] : undefined;
    const named = isNamed(many);
    const child = named ? expectIdentifier(cursor, `a ${word} name`) : many && key;
    if (!child || !expectSymbol(cursor, '{', `Open the ${word} with "{".`)) {
      const allowed = Object.keys(words).join(' and ');
      const msg = `Export "${name}" holds only fields and ${allowed} blocks, not "${key.value}".`;
      cursor.fail('world.unknown-block', msg, key.span, `Write fields and ${allowed} blocks.`);
      return skipStatement(cursor);
    }
    const body = parseFields(cursor, WORLD_PACK_TABLE[word], word, child.value);
    const span = joinSpans(key.span, body.close?.span ?? child.span);
    const label = named ? `${word} "${child.value}"` : `a ${word}`;
    if (labels.has(label)) {
      const msg = `Export "${name}" writes ${label} twice.`;
      cursor.fail('world.duplicate-block', msg, span, `Keep one, or give each its own name.`);
    }
    labels.add(label);
    children.push({ word, name: child.value, fields: body.fields, span });
  });
  const span = joinSpans(start, close?.span ?? start);
  for (const [word, many] of Object.entries(words)) {
    if (!isNeeded(many) || children.some((child) => child.word === word)) continue;
    const msg = `Export "${name}" has no ${word} block.`;
    cursor.fail('world.missing-block', msg, span, `Add ${word} { ... }.`);
  }
  return { name, fields, children, span };
};

const readOwnExport = (cursor: Cursor): OwnExport | null => {
  const start = consume(cursor).span;
  const kind = consume(cursor);
  const name = consume(cursor).value;
  const direct = Object.hasOwn(BODIES, kind.value) && isSymbol(cursor, '{');
  if (!direct && !expectSymbol(cursor, '=', `Write export ${kind.value} ${name} = <target>;.`)) {
    skipStatement(cursor);
    return null;
  }
  const file = current(cursor).kind === 'string' ? consume(cursor).value : undefined;
  if (
    direct ||
    (file !== undefined && ['structure', 'light'].includes(kind.value) && isSymbol(cursor, '{'))
  ) {
    consume(cursor);
    if (kind.value === 'district') {
      const { body, span } = parseDistrict(cursor, name, start);
      return { kind, name, span, district: body };
    }
    if (kind.value === 'terrain_source') {
      const terrain = parseTerrainSource(cursor, name, start);
      return { kind, name, span: terrain.span, terrain };
    }
    const body = readBody(cursor, kind.value, name, start);
    return { kind, name, span: body.span, file, body };
  }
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
const openModule = (
  source: string,
  path: string,
  diags: WorldIntentDiagnostic[],
  modules?: WorldPackModules,
  tokens?: ReturnType<typeof lexProgramSource>,
) => {
  const hit = modules?.get(path);
  if (hit?.source === source) return hit;
  const before = diags.length;
  const result = parseModule(source, path, diags, tokens);
  if (result && diags.length === before) modules?.set(path, result);
  return result;
};

const parseModule = (
  source: string,
  path: string,
  diags: WorldIntentDiagnostic[],
  lex = lexProgramSource(source),
) => {
  const before = diags.length;
  const fail = createDiagSink(path, diags);
  for (const d of lex.diagnostics)
    fail(d.code, d.message, d.span, d.hint ?? 'Fix the lexer error.');
  if (diags.length > before) return null;
  const { own, rest } = splitExports({ tokens: lex.tokens, diags, fail, index: 0 });
  if (diags.length > before) return null;
  const parsed = parseAshfoxTokens(rest, source, path);
  diags.push(...parsed.diagnostics.map((d) => ({ ...d, path })));
  const top = parsed.file?.top;
  if (!top) return null;
  const imports = top.block.statements.filter((stmt) => stmt.kind === 'import');
  const exports = top.block.statements.filter((stmt) => stmt.kind === 'export');
  const named = new Map<string, AshfoxNamedBlock[]>();
  for (const { declaration } of exports) {
    const { name } = declaration;
    if (name === null) continue;
    const group = named.get(name);
    if (group) group.push(declaration);
    else named.set(name, [declaration]);
  }
  return { source, own, top, imports, exports, named };
};

export type WorldPackModules = Map<string, NonNullable<ReturnType<typeof parseModule>>>;

interface ReadState<G extends WorldSolvedStructure> {
  readonly path: string;
  readonly module: string;
  readonly host: WorldPackHost<G>;
  readonly imports: Record<string, string>;
  readonly specifiers: readonly AshfoxImportStmt[];
  readonly open: (path: string, source: string) => ReturnType<typeof parseModule>;
  readonly exports: { readonly entry: WorldPackExport; readonly offset: number }[];
  readonly content: Record<string, WorldPackContent<G>>;
  readonly names: Set<string>;
  readonly refers: Set<string>;
  readonly diags: WorldIntentDiagnostic[];
  readonly fail: DiagSink;
}

const addExport = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  kind: WorldPackKind,
  name: string,
  span: SourceSpan,
  content: WorldPackContent<G> | null,
  extra?: Pick<
    WorldPackExport,
    'district' | 'terrain' | 'ref' | 'ports' | 'flightClearance' | 'thresholds'
  >,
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
  const target = (state.host.resolve ?? resolveImportPath)(state.path, specifier);
  const source = target === null ? undefined : state.host.read(target);
  if (target === null || source === undefined) {
    const msg = `Pack "${state.path}" names "${specifier}", which is not a loaded source.`;
    state.fail(
      'world.pack-missing',
      msg,
      span,
      'Use a relative .ashfox path or a declared library export.',
    );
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

const terrainPreset = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  ground: Readonly<Record<string, unknown>>,
  landforms: readonly ParsedChild[],
): WorldTerrainPreset =>
  ({
    seaLevelMeters: ground.sea,
    baseElevationMeters: ground.base,
    reliefMeters: ground.relief,
    maxBuildSlopeTicks: ground.max_slope,
    landforms: landforms.map((block) => {
      const form = resolvePackFields(state, 'landform', block);
      const retain = block.fields.retain_water;
      if (retain && form.kind === 'ridge') {
        const msg = `Ridge "${block.name}" sets retain_water, which only a basin holds.`;
        state.fail('world.retain-water-on-ridge', msg, retain.span, 'Remove retain_water.');
      }
      const at = (form.at ?? []) as readonly number[];
      return {
        kind: form.kind,
        xMeters: at[0],
        zMeters: at[1],
        radiusMeters: form.radius,
        deltaMeters: form.delta,
        retainWater: form.retain_water !== 'false',
      };
    }),
  }) as WorldTerrainPreset;

const importsOf = (
  path: string,
  imports: readonly AshfoxImportStmt[],
  resolve = resolveImportPath,
): Record<string, string> =>
  Object.fromEntries(
    imports.flatMap(({ alias, path: specifier }) => {
      const target = resolve(path, specifier);
      return target === null ? [] : [[alias, target]];
    }),
  );

/** Opens the module of a written name: `alias.name` is an import's, a bare name is this one's. */
const openRef = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  { parts, span }: ParsedWorldRef,
) => {
  const written = parts.join('.');
  const path =
    parts.length === 1 ? state.path : parts.length === 2 ? state.imports[parts[0]!] : undefined;
  if (path === undefined) {
    const msg = `"${written}" is not written as alias.name of an import.`;
    state.fail('world.unknown-pack', msg, span, 'Add import "./other.ashfox" as other;.');
    return null;
  }
  const source = state.host.read(path);
  if (source === undefined) {
    const msg = `"${written}" names "${path}", which is not a loaded source.`;
    state.fail('world.pack-missing', msg, span, `Load "${path}" or fix the import path.`);
    return null;
  }
  const opened = state.open(path, source);
  const name = parts[parts.length - 1]!;
  return opened && { ...opened, path, name, written, declarations: opened.named.get(name) ?? [] };
};

const readDesignRef = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  ref: ParsedWorldRef | undefined,
  target: 'block' | 'ambience_preset',
) => {
  const opened = ref && openRef(state, ref);
  if (!opened) return null;
  const { path, name, written, declarations } = opened;
  for (const { typedDesign: design } of declarations) {
    if (target === 'ambience_preset') {
      if (design?.schema === target) return { path, name };
      continue;
    }
    if (design?.schema === 'surface') return { path, name, schema: design.schema };
    if (design?.schema !== 'block') continue;
    if (design.value.form === 'full') return { path, name, schema: design.schema };
    const msg = `"${written}" is a ${design.value.form} block, and paving takes whole cubes.`;
    state.fail('world.wrong-export-kind', msg, ref.span, 'Name a form = full block or a surface.');
    return null;
  }
  const expected = target === 'block' ? 'block or surface' : target;
  const msg = `"${path}" has no ${expected} design "${name}".`;
  state.fail(
    'world.pack-missing-export',
    msg,
    ref.span,
    `Export design ${name} : ${target} there.`,
  );
  return null;
};

const addAudio = <G extends WorldSolvedStructure>(state: ReadState<G>, body: ParsedBody) => {
  const rules = body.children.flatMap((child) => {
    const values = resolvePackFields(state, 'rule', child);
    const ref = values.preset as ParsedWorldRef | undefined;
    const preset = readDesignRef(state, ref, 'ambience_preset');
    if (!preset) return [];
    const { near_water, above, below, stages, space } = values;
    const facts = { nearWaterMeters: near_water, aboveMeters: above, belowMeters: below };
    const written = Object.entries({ ...facts, stages, space }).filter(([, v]) => v !== undefined);
    return [{ name: child.name, preset, ...Object.fromEntries(written) } as WorldAmbienceRule];
  });
  resolvePackFields(state, 'audio', body);
  const sources = [...new Set([state.path, ...rules.map((rule) => rule.preset.path)])];
  addExport(state, 'audio', body.name, body.span, { kind: 'audio', sources, rules });
};

const designKind = (schema: string): WorldPackKind | undefined =>
  (Object.keys(WORLD_PACK_KINDS) as WorldPackKind[]).find((kind) =>
    WORLD_PACK_KINDS[kind].designs?.includes(schema),
  );

/**
 * `alias.design` where the alias imports a structure file: the object key of that named design.
 * Undefined when the written name is not one of a file; null when the file has no such design.
 */
const fileDesign = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  imports: Readonly<Record<string, string>>,
  ref: string,
  span: SourceSpan,
): string | null | undefined => {
  const [alias, name] = ref.split('.');
  if (name === undefined) return undefined;
  const file = imports[alias!];
  if (file === undefined) return undefined;
  const source = state.host.read(file);
  if (source === undefined || programTopKind(source) !== 'structure') return undefined;
  const declared = state
    .open(file, source)
    ?.named.get(name)
    ?.some(({ blockKind, typedDesign }) => blockKind === 'design' && !typedDesign);
  if (declared) return `${file}#${name}`;
  const msg = `"${file}" has no design "${name}".`;
  state.fail('world.pack-missing-export', msg, span, `Export design ${name} { } there.`);
  return null;
};

type Followed = WorldContentRef & { readonly source?: string; readonly block?: string };

const followExport = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  ref: ParsedWorldRef,
  kinds: readonly WorldPackKind[],
  files: WorldFieldSpec['files'],
  seen = new Set<string>(),
): Followed | null => {
  const opened = openRef(state, ref);
  if (!opened) return null;
  const { path, name, written, own, declarations } = opened;
  const { span } = ref;
  state.refers.add(path);
  const entry = own.find((candidate) => candidate.name === name);
  let kind = entry?.kind.value;
  for (const { blockKind, typedDesign } of declarations) {
    // Of the plain blocks only a look is an export by its own kind.
    const plain = blockKind === 'look' ? blockKind : `a ${blockKind} block`;
    kind = typedDesign ? (designKind(typedDesign.schema) ?? typedDesign.schema) : plain;
  }
  if (kind === undefined) {
    const msg = `"${path}" exports nothing named "${name}".`;
    state.fail('world.pack-missing-export', msg, span, `Export "${name}" there.`);
  } else if (!(kinds as readonly string[]).includes(kind)) {
    const msg = `"${written}" is ${kind}, but this field takes ${kinds.join(' or ')}.`;
    state.fail('world.wrong-export-kind', msg, span, `Name a ${kinds.join(' or ')} export.`);
  } else if (entry?.ref === undefined) {
    if (kind === 'block') return { path, name, block: `${opened.top.name}.${name}` };
    if (!files) return { path, name };
    const source = readTarget({ ...state, path }, entry?.file!, files, span);
    return source === null ? null : { path, name, ...(source && { source }) };
  } else {
    const imports = importsOf(path, opened.imports, state.host.resolve);
    const object = kind === 'prop' && fileDesign(state, imports, entry.ref, span);
    if (object) return { path, name, ...(files && { source: object }) };
    const key = `${path} ${name}`;
    if (!seen.has(key)) {
      seen.add(key);
      return followExport(
        { ...state, path, imports },
        { parts: entry.ref.split('.'), span },
        kinds,
        files,
        seen,
      );
    }
    const msg = `"${written}" forwards back to itself in a cycle.`;
    state.fail('world.pack-cyclic-export', msg, span, `Point "${name}" to a concrete export.`);
  }
  return null;
};

const followRefs = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  table: keyof typeof WORLD_PACK_TABLE,
  values: Readonly<Record<string, unknown>>,
  sources: Set<string>,
): Record<string, Followed | readonly Followed[]> => {
  // An inherited field holds the same parsed reference, which is followed and reported once.
  const followed = new Map<ParsedWorldRef, Followed | null>();
  const result: Record<string, Followed | readonly Followed[]> = {};
  const rows: Readonly<Record<string, WorldFieldSpec>> = WORLD_PACK_TABLE[table];
  for (const [field, { packRefs, files, valueKind }] of Object.entries(rows)) {
    const written = values[field];
    if (!packRefs || !written) continue;
    const follow = (ref: ParsedWorldRef) => {
      const cached = followed.get(ref);
      if (cached !== undefined) return cached;
      const found = followExport(state, ref, packRefs, files);
      followed.set(ref, found);
      if (found?.path) sources.add(found.path);
      const file = found?.source?.split('#')[0];
      if (file) sources.add(file);
      return found;
    };
    if (valueKind === 'refOrList') {
      result[field] = (written as readonly ParsedWorldRef[]).flatMap((ref) => follow(ref) ?? []);
    } else {
      const found = follow(written as ParsedWorldRef);
      if (found) result[field] = found;
    }
  }
  return result;
};

const addTerrain = <G extends WorldSolvedStructure>(state: ReadState<G>, body: ParsedBody) => {
  const values = resolvePackFields(state, 'terrain', body);
  const preset = terrainPreset(state, values, body.children);
  const used = new Set([state.path]);
  const ground = followRefs(state, 'terrain', values, used) as WorldGround;
  const needed = Object.values(WORLD_PACK_TABLE.terrain).flatMap((spec: WorldFieldSpec) =>
    (spec.needs ?? []).map((name) => name as WorldThreshold),
  );
  const written = [...new Set(needed)].flatMap((name) => {
    const value = body.fields[name]?.value;
    return value ? [[name, value] as const] : [];
  });
  const content = { kind: 'terrain' as const, sources: [...used], preset, ground };
  const thresholds = Object.fromEntries(written) as WorldPackExport['thresholds'];
  const extra = written.length ? { thresholds } : undefined;
  addExport(state, 'terrain', body.name, body.span, content, extra);
};

const readDecoration = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  block: ParsedChild,
  sources: Set<string>,
): WorldDecoration | undefined => {
  const values = resolvePackFields(state, 'decoration', block);
  const prop = followRefs(state, 'decoration', values, sources).use as Followed | undefined;
  if (!prop) return undefined;
  const { path, name, source } = prop;
  const decoration = { use: { path, name }, density: values.density as number };
  if (source) return { ...decoration, source };
  if (prop.block) return { ...decoration, block: prop.block };
  return undefined;
};

const addSurface = <G extends WorldSolvedStructure>(state: ReadState<G>, body: ParsedBody) => {
  const blocks = body.children.filter((child) => child.word === 'layer');
  const layers = blocks.flatMap((child) => {
    const layer = resolvePackFields(state, 'layer', child);
    const ref = layer.block as ParsedWorldRef | undefined;
    const block = readDesignRef(state, ref, 'block');
    if (!block?.schema) return [];
    const weight = layer.weight as number;
    return [{ name: child.name, block, weight, edge: (layer.edge ?? weight) as number }];
  });
  for (const share of ['weight', 'edge'] as const) {
    if (layers.length === 0 || layers.some((layer) => layer[share] > 0)) continue;
    const msg = `Surface "${body.name}" has ${share} 0 on every layer.`;
    state.fail('world.empty-share', msg, body.span, `Give one layer ${share} above 0.`);
  }
  const patchBlocks = resolvePackFields(state, 'surface', body).patch as number;
  const block = body.children.find((child) => child.word === 'decoration');
  const used = new Set([state.path, ...layers.map((layer) => layer.block.path)]);
  const decoration = block && readDecoration(state, block, used);
  const sources = [...used];
  const kind = 'surface' as const;
  const content = { kind, sources, patchBlocks, layers, ...(decoration && { decoration }) };
  addExport(state, 'surface', body.name, body.span, content);
};

type KitKind = 'curve' | 'street' | 'edge' | 'square' | 'light';

/** What a table cannot say of one record: how its values must agree with each other. */
const KIT_CHECKS: Readonly<
  Record<KitKind, (values: Readonly<Record<string, unknown>>) => string | undefined>
> = {
  curve: (values) => {
    const distance = (values.distance ?? []) as readonly number[];
    const cover = (values.cover ?? []) as readonly number[];
    if (distance.length === 0 || distance.length !== cover.length)
      return 'needs one cover for each distance, and at least one';
    if (distance.some((at, index) => index > 0 && at <= distance[index - 1]!))
      return 'has distances that do not rise';
    return undefined;
  },
  street: ({ shore_limit, shore_wish, sidewalk, width, profile, bands }) => {
    if ((width === undefined) === (profile === undefined))
      return 'needs width or profile, one of them';
    const samples = (profile ?? { distance: [0], width: [width] }) as {
      readonly distance: readonly number[];
      readonly width: readonly number[];
    };
    const { distance = [], width: widths = [] } = samples;
    if (distance.length === 0 || distance.length !== widths.length)
      return 'needs one width for each distance, and at least one';
    if (distance.some((at, index) => index > 0 && at <= distance[index - 1]!))
      return 'has distances that do not rise';
    // The side without the extra cell of an even width is the shorter one.
    const half = Math.floor((Math.min(...widths) - 1) / 2) + 0.5;
    const placed = bands as readonly {
      readonly offset: number;
      readonly width: number;
    }[];
    if (placed.some((band) => Math.abs(band.offset) + band.width / 2 > half))
      return 'has a band outside its narrowest travel way';
    if ((shore_wish as number) < (shore_limit as number))
      return 'wishes to be nearer to the shore than its limit';
    const { rise = 0 } = (sidewalk ?? {}) as { rise?: number };
    return rise % 0.5 === 0 ? undefined : 'raises its sidewalk by neither 0b nor 0.5b';
  },
  edge: ({ spacing, density, attach, from, reach, items }) => {
    if ((spacing === undefined) === (density === undefined))
      return 'needs spacing or density, one of them';
    const onWall = attach === 'wall';
    if (onWall && (items as { use?: Followed }[]).some((item) => item.use?.block))
      return 'needs ground beneath a crossed block';
    return (from !== undefined) === onWall && (reach !== undefined) === onWall
      ? undefined
      : 'states from and reach exactly when attach = wall';
  },
  light: () => undefined,
  square: ({ center, bypass }) =>
    (center === undefined) === (bypass === undefined)
      ? undefined
      : 'states bypass exactly when it has a center',
};

/** A curve, street, edge, square or light: its fields and blocks, with the references followed. */
const addKit = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  kind: KitKind,
  body: ParsedBody,
  /** The model of a light. */
  object?: string,
) => {
  const used = new Set(object ? [state.path, object] : [state.path]);
  const record = (table: keyof typeof WORLD_PACK_TABLE, block: ParsedBlock) => {
    const values = resolvePackFields(state, table, block);
    return { ...values, ...followRefs(state, table, values, used) };
  };
  const values: Record<string, unknown> = record(kind, body);
  for (const [word, many] of Object.entries(BODIES[kind]!)) {
    const found = body.children.filter((child) => child.word === word);
    const records = found.map((child) => ({
      ...(isNamed(many) && { name: child.name }),
      ...record(child.word, child),
    }));
    if (isNamed(many)) values[`${word}s`] = records;
    else if (records[0]) values[word] = records[0];
  }
  const fault = KIT_CHECKS[kind](values);
  if (fault) {
    const msg = `The ${kind} "${body.name}" ${fault}.`;
    state.fail(`world.invalid-${kind}`, msg, body.span, 'Make the values of the block agree.');
  }
  const sources: readonly string[] = [...used];
  const content = { kind, sources, ...values, ...(object && { object }) } as WorldPackContent<G>;
  addExport(state, kind, body.name, body.span, content);
};

const readOwn = <G extends WorldSolvedStructure>(state: ReadState<G>, own: OwnExport) => {
  const { span, file, ref, body } = own;
  if (!Object.hasOwn(WORLD_PACK_KINDS, own.kind.value)) {
    const msg = `A pack has no export kind "${own.kind.value}".`;
    const hint = hintClosest(own.kind.value, Object.keys(WORLD_PACK_KINDS));
    state.fail('world.unknown-kind', msg, own.kind.span, hint);
    return;
  }
  const kind = own.kind.value as WorldPackKind;
  const rule = WORLD_PACK_KINDS[kind];
  if (own.district || own.terrain) {
    const { district, terrain } = own;
    for (const path of Object.values(state.imports))
      if (programTopKind(state.host.read(path) ?? '') === 'module') state.refers.add(path);
    addExport(state, kind, own.name, span, null, { district, terrain });
  } else if (body && kind === 'surface') {
    addSurface(state, body);
  } else if (body && kind === 'audio') {
    addAudio(state, body);
  } else if (body && kind === 'terrain') {
    addTerrain(state, body);
  } else if (body && file === undefined) {
    addKit(state, kind as KitKind, body);
  } else if (ref !== undefined) {
    readAlias(state, own, kind, ref);
  } else if (!rule.files) {
    const msg = `A ${kind} export cannot name a file.`;
    state.fail('world.invalid-export', msg, span, `Write ${rule.forms[0]}`);
  } else {
    readFileExport(state, own, kind, rule.files);
  }
};

/** An export that names another export, or a design of an object file. */
const readAlias = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  { name, span }: OwnExport,
  kind: WorldPackKind,
  ref: string,
): void => {
  const object = kind === 'prop' ? fileDesign(state, state.imports, ref, span) : undefined;
  if (object === null) return;
  if (object !== undefined) {
    const sources = [object.slice(0, object.indexOf('#'))];
    addExport(state, kind, name, span, { kind: 'prop', sources, object });
    return;
  }
  const [alias, target] = ref.split('.');
  const path = target === undefined ? undefined : state.imports[alias!];
  if (path !== undefined) state.refers.add(path);
  addExport(state, kind, name, span, null, { ref });
};

/** An export that names a file: a prop, an actor, or a structure with the facts of its building. */
const readFileExport = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  { name, span, file, body }: OwnExport,
  kind: WorldPackKind,
  files: NonNullable<(typeof WORLD_PACK_KINDS)[WorldPackKind]['files']>,
): void => {
  const target = readTarget(state, file!, files, span);
  if (!target) return;
  const sources = [target];
  if (kind === 'light') {
    addKit(state, kind, body ?? { name, span, fields: {}, children: [] }, target);
    return;
  }
  if (kind !== 'structure') {
    const content = { kind: kind as 'prop' | 'actor', sources, object: target };
    addExport(state, kind, name, span, content);
    return;
  }
  const facts = resolvePackFields(state, 'structure', body ?? { fields: {}, span });
  const { plinth, vines } = facts as { plinth: number; vines: readonly string[] };
  if (plinth > 0 && facts.foundation === undefined) {
    const msg = `Structure "${name}" takes a plinth and states no foundation.`;
    state.fail('world.missing-field', msg, span, 'Add foundation = <surface>;.');
  }
  const used = new Set(sources);
  const faced = followRefs(state, 'structure', facts, used) as { foundation?: WorldContentRef };
  const grid = solve(state, target, span);
  if (grid) {
    const ports = doorPorts(grid);
    const content = { kind, sources: [...used], grid, plinth, vines, ...faced };
    addExport(state, kind, name, span, content, { ports });
  }
};

/** An actor design flies when it states a positive length; anything else written there fails. */
const readFlight = <G extends WorldSolvedStructure>(
  state: ReadState<G>,
  actor: WorldActorBehaviour,
  span: SourceSpan,
): ParsedWorldNumber | null | undefined => {
  const expr = actor.value.flight_clearance as AshfoxExpr | undefined;
  if (actor.schema === 'animal') {
    const { dwell, daylight } = actor.value;
    if (expr ? dwell !== undefined || daylight !== undefined : dwell === undefined) {
      const msg = expr
        ? 'Flying animals cannot use dwell or daylight.'
        : 'Ground animals need dwell for feeding.';
      state.fail(
        'world.invalid-flight-behaviour',
        msg,
        span,
        expr ? 'Remove dwell and daylight.' : 'Write dwell = 6;',
      );
      return null;
    }
  }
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

function readCrossedBlock<G extends WorldSolvedStructure>(
  state: ReadState<G>,
  name: string,
  span: SourceSpan,
  typedDesign: Extract<AshfoxNamedBlock['typedDesign'], { schema: 'crossed_block' }>,
) {
  const { base, strokes, ramp, petals } = typedDesign.value;
  const opened = openRef(state, { parts: base.split('.'), span });
  if (!opened) return;
  const design = opened.declarations[0]?.typedDesign;
  if (design?.schema !== 'crossed_base') {
    state.fail(
      'world.wrong-export-kind',
      `Expected a crossed_base design at "${base}".`,
      span,
      'Name a crossed_base from an imported module.',
    );
    return;
  }
  const texture = {
    ...design.value,
    strokes: strokes ?? design.value.strokes,
    ramp: ramp ?? design.value.ramp,
    petals,
  };
  if (texture.strokes.some((s) => s.ink >= texture.ramp.length)) {
    state.fail(
      'world.invalid-export',
      `Stroke in "${name}" uses an undefined pigment.`,
      span,
      'Choose a zero-based index in the resolved ramp.',
    );
    return;
  }
  const sources = [state.path, opened.path];
  addExport(state, 'block', name, span, { kind: 'block', sources, file: opened.path, texture });
}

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
  if (typedDesign.schema === 'crossed_block') {
    readCrossedBlock(state, name, span, typedDesign);
    return;
  }
  if (typedDesign.schema === 'quality_profile') {
    addExport(state, 'quality', name, span, {
      kind: 'quality',
      sources,
      profile: typedDesign.value,
    });
    return;
  }
  const kind = designKind(typedDesign.schema);
  if (kind === 'surface') {
    // A surface design alone is a plain pavement: the same record with one layer.
    const block = { path: state.path, name, schema: 'surface' as const };
    const layers = [{ name, block, weight: 1, edge: 1 }];
    const patch = resolvePackFields(state, 'surface', { fields: {}, span }).patch as number;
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
    const content = { kind, sources: [target, state.path], object: target, behaviour };
    addExport(state, kind, name, span, content, flightClearance && { flightClearance });
  }
};

function checkAliases(imports: readonly AshfoxImportStmt[], fail: DiagSink) {
  const aliases = new Set<string>();
  for (const { alias, span } of imports) {
    if (aliases.has(alias))
      fail(
        'world.duplicate-import',
        `Duplicate import alias "${alias}".`,
        span,
        'Use a unique alias.',
      );
    aliases.add(alias);
  }
}

/** Reads one pack module. Forwarded exports name packs that the caller reads the same way. */
export const readWorldPack = <G extends WorldSolvedStructure>(
  source: string,
  path: string,
  host: WorldPackHost<G>,
): WorldPackReadResult<G> => {
  const diags: WorldIntentDiagnostic[] = [];
  const fail = createDiagSink(path, diags);
  const failed = () => deepFreeze({ pack: null, diagnostics: diags });
  const modules: WorldPackModules = host.modules ?? new Map();
  const open = (file: string, text: string) => openModule(text, file, diags, modules);
  const opened = open(path, source);
  if (!opened) return failed();
  const { own, top } = opened;
  if (top.kind !== 'module') {
    const msg = `A pack is a module, but "${path}" declares a ${top.kind}.`;
    fail('world.invalid-pack', msg, top.span, 'Write ashfox 1 module <name> { ... }.');
    return failed();
  }
  const imports = importsOf(path, opened.imports, host.resolve);
  checkAliases(opened.imports, fail);
  const state: ReadState<G> = {
    path,
    module: top.name,
    host: { ...host, read: (file) => (file === path ? source : host.read(file)) },
    imports,
    open,
    specifiers: opened.imports.filter(({ alias, path, pathSpan }) => {
      if (Object.hasOwn(imports, alias)) return true;
      const msg = `Import "${path}" is not a relative .ashfox path or a declared library export.`;
      fail(
        'world.invalid-import',
        msg,
        pathSpan,
        'Import a declared library export or a relative file.',
      );
      return false;
    }),
    exports: [],
    content: {},
    names: new Set(),
    refers: new Set(),
    diags,
    fail,
  };
  for (const entry of own) readOwn(state, entry);
  for (const stmt of opened.exports) {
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
  const refers = [...state.refers].filter((other) => other !== path);
  return deepFreeze({ pack: { module, content: state.content, refers }, diagnostics: diags });
};

/**
 * What a pack module names: the modules it imports and the files it exports. Null for a module that
 * writes no export of a pack's own forms.
 */
export const readWorldPackImports = (source: string, path: string, modules?: WorldPackModules) => {
  const lex = lexProgramSource(source);
  const { tokens } = lex;
  if (!tokens.some((_, at) => startsOwnExport(tokens, at))) return null;
  const diagnostics: WorldIntentDiagnostic[] = [];
  const opened = openModule(source, path, diagnostics, modules, lex);
  const imports = opened?.imports.map((stmt) => stmt.path);
  const files = opened?.own.flatMap(({ file }) => (file === undefined ? [] : [file]));
  const named = [...(imports ?? []), ...(files ?? [])];
  return { id: opened?.top.name ?? '', imports: [...new Set(named)], diagnostics };
};
