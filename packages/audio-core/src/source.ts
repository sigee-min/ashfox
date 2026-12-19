import {
  scanProgram,
  expandStaticForTokens,
  afterStatement,
  HOOK_PASS_KINDS,
} from '@ashfox/internal-contracts/program';
import { roundedScalar } from './scalar';
import { SOUND_SOURCE_KINDS } from './readSource';
import {
  choices,
  parseDesignExpr,
  coerceDesignExprUnit,
  DECLARED_DESIGN_UNITS,
  exceedsUtf8ByteLimit,
  literalExpression,
  type DesignAstExpr,
  type LineTableSpan,
} from '@ashfox/internal-contracts';
import type { SoundRecipe } from './contract';
import { MAX_SOUND_SEQUENCES, list, SoundSyntaxError, SOUND_DOCS_HINT } from './validate';
import { readRecipe } from './read';
import { applySoundDefaults, parseParamBlock, type SoundParameter } from './soundParams';
import { SoundParser, parseUnitScalar, parseEnumIdent, soundAssignments } from './sourceBlock';
import type { ParamEntry, UnitDim } from './soundUnits';
import {
  resolvePendingSoundDesigns,
  type PendingSoundDesign,
  type SoundDesignCheck,
} from './design';
import {
  parseLoopBlock,
  parseMasterBlock,
  parseSeqDecl,
  parseSpaceBlock,
  parseVoiceBlock,
} from './sourceVoice';

export interface SoundImportDecl {
  readonly pathSpan: LineTableSpan;
  readonly path: string;
  readonly alias: string;
  readonly params?: Readonly<Record<string, SoundParameter>>;
}
export interface SoundNamedDecl {
  readonly exported: boolean;
  readonly id: string;
  readonly value: Readonly<Record<string, unknown>>;
}
export interface SoundOutputRaw {
  readonly format: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}
export interface SoundPreviewRaw {
  readonly name: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly fieldSpans: Readonly<Record<string, LineTableSpan>>;
}
/**
 * Source text from which a `SoundSourceUnit` was parsed. Kept on an enumerable symbol so
 * shallow unit spreads (`{ ...unit, params }`) preserve provenance while JSON, digests and
 * key-closed readers (`Object.keys`) never see it.
 */
export const SOUND_UNIT_SOURCE: unique symbol = Symbol('ashfox.soundUnitSource');

export interface SoundSourceUnit {
  readonly [SOUND_UNIT_SOURCE]?: string;
  readonly kind: 'sound' | 'module';
  readonly id: string;
  readonly imports: readonly SoundImportDecl[];
  readonly hookAliases?: readonly string[];
  readonly params: Readonly<Record<string, SoundParameter>>;
  readonly designs?: Readonly<Record<string, Readonly<Record<string, ParamEntry>>>>;
  readonly pendingDesigns?: readonly PendingSoundDesign[];
  readonly outputs: readonly SoundOutputRaw[];
  readonly previews: readonly SoundPreviewRaw[];
  readonly voices: readonly SoundNamedDecl[];
  readonly sequences: readonly SoundNamedDecl[];
  readonly body: Readonly<Record<string, unknown>>;
  readonly report: (error: unknown) => never;
}

const MAX_SOUND_SOURCE_BYTES = 262144;
const BODY_BLOCKS: Record<string, readonly [string, (c: SoundParser) => Record<string, unknown>]> =
  {
    space: ['space', parseSpaceBlock],
    loop: ['playback', parseLoopBlock],
    master: ['output', parseMasterBlock],
  };
const ROOT_SCALARS: Record<string, UnitDim | 'enum' | 'playback'> = {
  profile: 'enum',
  duration: 'sec',
  sample_rate: 'hz',
  channels: 'raw',
  seed: 'raw',
  playback: 'playback',
};
const SOUND_BODY_KEYS = [
  'outputs',
  'preview',
  'variants',
  ...Object.keys(BODY_BLOCKS),
  ...Object.keys(ROOT_SCALARS),
];

interface SoundUnitDraft {
  readonly kind: 'sound' | 'module';
  readonly imports: SoundImportDecl[];
  readonly aliases: Set<string>;
  readonly hookAliases: Set<string>;
  readonly params: Record<string, SoundParameter>;
  readonly designs: Record<string, Record<string, ParamEntry>>;
  readonly pendingDesigns: PendingSoundDesign[];
  readonly outputs: SoundOutputRaw[];
  readonly previews: SoundPreviewRaw[];
  readonly voices: SoundNamedDecl[];
  readonly sequences: SoundNamedDecl[];
  readonly sequenceNames: Set<string>;
  readonly voiceNames: Set<string>;
  readonly body: Record<string, unknown>;
  seenNonImport: boolean;
}

const checkExportScope = (cursor: SoundParser, exported: boolean, draft: SoundUnitDraft): void => {
  if (exported && draft.kind !== 'module') cursor.fail('export applies only inside module');
  if (draft.kind === 'module' && !exported) cursor.fail('module declarations must be exported');
};

const parseNamedItem = (
  cursor: SoundParser,
  kind: 'voice' | 'seq',
  exported: boolean,
  draft: SoundUnitDraft,
): void => {
  checkExportScope(cursor, exported, draft);
  const id = cursor.name();
  if (kind === 'voice') {
    cursor.take(':');
    const rawType = cursor.name();
    const sourceKind = SOUND_SOURCE_KINDS.includes(rawType)
      ? rawType
      : cursor.fail(
          `unknown voice source type "${rawType}"`,
          undefined,
          choices(rawType, SOUND_SOURCE_KINDS),
        );
    if (draft.voiceNames.has(id)) cursor.fail(`duplicate voice ${id}`);
    draft.voiceNames.add(id);
    cursor.markAfter(`recipe.voices[${draft.voices.length}]`);
    draft.voices.push({
      exported,
      id,
      value: parseVoiceBlock(cursor, `voice.${id}`, sourceKind, draft.voices.length),
    });
    return;
  }
  if (draft.sequenceNames.has(id)) {
    const point = cursor.tokens[cursor.index - 1]!.span.end;
    cursor.failAt({ start: point, end: point }, `duplicate seq ${id}`);
  }
  draft.sequenceNames.add(id);
  const path = `recipe.sequences[${draft.sequences.length}]`;
  cursor.markAfter(path);
  if (draft.sequences.length === MAX_SOUND_SEQUENCES) cursor.markAfter('recipe.sequences');
  if (cursor.tryTake('=')) {
    // `seq <id> = alias.seq_id;` instantiates an exported module sequence in the owning unit.
    if (exported)
      cursor.fail('export seq requires a body', undefined, undefined, 'sound.seq-reference');
    const ref = cursor.dotted();
    if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(ref))
      cursor.fail(
        `expected alias.seq_id, got "${ref}"`,
        undefined,
        undefined,
        'sound.seq-reference',
      );
    cursor.take(';');
    draft.sequences.push({ exported, id, value: { $seq: ref } });
    return;
  }
  draft.sequences.push({ exported, id, value: parseSeqDecl(cursor, `sequence.${id}`, path) });
};

const parsePreview = (cursor: SoundParser, start: number): SoundPreviewRaw => {
  const name = cursor.symbol !== '{' ? cursor.name() : 'default';
  cursor.take('{');
  const properties: Record<string, unknown> = {};
  const fieldSpans: Record<string, LineTableSpan> = Object.create(null);
  cursor.statements(() => {
    const fieldStart = cursor.index;
    const k = cursor.name();
    if (Object.hasOwn(properties, k)) cursor.fail(`duplicate field ${k}`);
    cursor.take('=');
    if (k === 'size') {
      cursor.take('(');
      const w = roundedScalar(parseUnitScalar(cursor, 'raw'));
      cursor.take(',');
      properties[k] = [w, roundedScalar(parseUnitScalar(cursor, 'raw'))];
      cursor.take(')');
    } else if (cursor.current.kind === 'string') properties[k] = cursor.read('string').value;
    else if (cursor.current.kind !== 'identifier')
      properties[k] = roundedScalar(parseUnitScalar(cursor, 'raw'));
    else {
      const w = cursor.dotted();
      properties[k] = w === 'true' ? true : w === 'false' ? false : w;
    }
    cursor.take(';');
    fieldSpans[k] = cursor.span(fieldStart);
  });
  cursor.take('}');
  fieldSpans[''] = cursor.span(start);
  return { name, properties, fieldSpans };
};

const parseSoundBodyStmt = (
  cursor: SoundParser,
  first: string,
  keyOffset: number,
  draft: SoundUnitDraft,
): void => {
  if (first === 'outputs') {
    cursor.take('=');
    cursor.take('[');
    while (cursor.symbol !== ']') {
      draft.outputs.push({ format: cursor.name(), attributes: {} });
      if (!cursor.tryTake(',')) break;
    }
    cursor.take(']');
    cursor.take(';');
    return;
  }
  if (first === 'preview') {
    draft.previews.push(parsePreview(cursor, keyOffset));
    return;
  }
  if (first === 'variants') {
    if (Object.hasOwn(draft.body, 'variants')) cursor.fail('duplicate variants');
    draft.body.variants = Object.entries(soundAssignments(cursor, 'variants')).map(
      ([id, seed]) => ({
        id,
        seed,
      }),
    );
    return;
  }
  if (Object.hasOwn(BODY_BLOCKS, first)) {
    const [field, fn] = BODY_BLOCKS[first]!;
    if (Object.hasOwn(draft.body, field)) cursor.fail(`duplicate ${first}`);
    draft.body[field] = fn(cursor);
    return;
  }
  if (!Object.hasOwn(ROOT_SCALARS, first))
    return cursor.fail(
      `unknown recipe field "${first}"`,
      undefined,
      choices(first, SOUND_BODY_KEYS),
    );
  const dim = ROOT_SCALARS[first]!;
  cursor.mark(`recipe.${first}`, keyOffset);
  if (Object.hasOwn(draft.body, first)) cursor.fail(`duplicate property ${first}`);
  cursor.take('=');
  if (dim === 'enum') draft.body[first] = parseEnumIdent(cursor);
  else if (dim === 'playback') {
    if (parseEnumIdent(cursor) !== 'oneshot')
      cursor.fail('playback accepts only oneshot; use loop { ... }');
    draft.body.playback = { kind: 'oneshot' };
  } else draft.body[first] = parseUnitScalar(cursor, dim);
  cursor.take(';');
};

const designExpression = (cursor: SoundParser): DesignAstExpr => {
  const start = cursor.index;
  while (cursor.current.kind !== 'eof' && cursor.symbol !== ';' && cursor.symbol !== '}')
    cursor.index++;
  const expr = parseDesignExpr(cursor.tokens.slice(start, cursor.index));
  const span = cursor.span(start);
  if (!expr) return cursor.failAt(span, 'expected design expression');
  cursor.take(';');
  return { ...expr, span };
};

const parseSoundDesignDecl = (cursor: SoundParser, draft: SoundUnitDraft): void => {
  if (draft.kind !== 'module') cursor.fail('export design applies only inside module');
  const designId = cursor.name();
  cursor.take('{');
  const fields: Record<string, ParamEntry> = {};
  const rawDesigns: Record<string, DesignAstExpr> = {};
  const checks: SoundDesignCheck[] = [];
  cursor.statements(() => {
    const field = cursor.name();
    if (field === 'check') {
      const name = cursor.name();
      cursor.take('=');
      const expr = designExpression(cursor);
      checks.push({ name, expr, span: expr.span });
      return;
    }
    cursor.take(':');
    const fieldType = cursor.name();
    if (cursor.tryTake('<')) {
      cursor.name();
      cursor.take('>');
    }
    cursor.take('=');
    const expr = designExpression(cursor);
    const literal = expr.kind === 'unary' ? expr.operand : expr;
    if (literal.kind === 'number') {
      const sign = expr.kind === 'unary' && expr.operator === '-' ? -1 : 1;
      fields[field] = {
        value: sign * Number(literal.text),
        ...(literal.rawUnit ? { unit: literal.rawUnit } : {}),
      };
    }
    rawDesigns[field] =
      expr.kind === 'path' && expr.segments.length === 1
        ? { kind: 'string', value: expr.value, span: expr.span }
        : coerceDesignExprUnit(expr, DECLARED_DESIGN_UNITS[fieldType] ?? null);
  });
  cursor.take('}');
  draft.pendingDesigns.push({ designId, fields, rawDesigns, checks });
};

const readHookReferences = (cursor: SoundParser, aliases: Set<string>) => {
  const end = afterStatement(cursor.tokens, cursor.index);
  for (; cursor.index < end; cursor.index++) {
    const token = cursor.current;
    if (
      token.kind === 'identifier' &&
      cursor.tokens[cursor.index + 1]?.kind === 'symbol' &&
      cursor.tokens[cursor.index + 1]?.value === '.' &&
      cursor.tokens[cursor.index - 1]?.value !== '.'
    )
      aliases.add(token.value);
  }
};

const parseUnitStatement = (cursor: SoundParser, draft: SoundUnitDraft): void => {
  const keyOffset = cursor.index;
  const first = cursor.name();
  if (first === 'import') {
    if (draft.seenNonImport) cursor.fail('imports must appear at top of block');
    const { value: p, span: pathSpan } = cursor.read('string');
    if (cursor.name() !== 'as') cursor.fail('expected as after import path');
    const alias = cursor.name();
    const params = cursor.symbol === '{' ? parseParamBlock(cursor) : undefined;
    if (params) cursor.tryTake(';');
    else cursor.take(';');
    if (draft.aliases.has(alias)) cursor.fail(`duplicate import alias ${alias}`);
    draft.aliases.add(alias);
    draft.imports.push({ path: p, pathSpan, alias, ...(params ? { params } : {}) });
    return;
  }
  draft.seenNonImport = true;
  if (first === 'params') parseParamBlock(cursor, draft.params);
  else if (first === 'voice' || first === 'seq') parseNamedItem(cursor, first, false, draft);
  else if (HOOK_PASS_KINDS.has(first)) readHookReferences(cursor, draft.hookAliases);
  else if (first === 'export') {
    const k = cursor.name();
    if (k === 'voice' || k === 'seq') parseNamedItem(cursor, k, true, draft);
    else if (k === 'design') parseSoundDesignDecl(cursor, draft);
    else if (k === 'schema') readHookReferences(cursor, draft.hookAliases);
    else cursor.fail('expected voice, seq, design, or schema after export');
  } else if (draft.kind === 'module')
    cursor.fail('module allows only import, params, and export voice/seq/design/schema');
  else parseSoundBodyStmt(cursor, first, keyOffset, draft);
};

export const parseSoundUnit = (source: string, file = 'sound.ashfox'): SoundSourceUnit => {
  if (exceedsUtf8ByteLimit(source, MAX_SOUND_SOURCE_BYTES))
    throw new SoundSyntaxError(
      file,
      literalExpression(0).span,
      'sound source exceeds 256 KiB',
      SOUND_DOCS_HINT,
    );
  const scanned = scanProgram(source, Infinity);
  const [header, version] = scanned.tokens;
  if (
    header?.kind !== 'identifier' ||
    header.value !== 'ashfox' ||
    version?.kind !== 'number' ||
    version.value !== '1'
  )
    throw new SoundSyntaxError(
      file,
      version?.span ?? header!.span,
      'expected "ashfox 1" header with whitespace',
      SOUND_DOCS_HINT,
    );
  const { tokens, diagnostics } = scanned.diagnostics.length
    ? scanned
    : expandStaticForTokens(scanned.tokens);
  const issue = diagnostics[0];
  if (issue)
    throw new SoundSyntaxError(file, issue.span, issue.message, SOUND_DOCS_HINT, issue, issue.code);
  const cursor = new SoundParser(tokens, file);
  if (tokens.length > 16001) cursor.failAt(tokens[16000]!.span, 'token budget exceeded');
  cursor.index = 2;
  const rawKind = cursor.name();
  if (rawKind !== 'sound' && rawKind !== 'module') return cursor.fail('expected sound or module');
  cursor.mark('recipe.id');
  const draft: SoundUnitDraft = {
    kind: rawKind,
    imports: [],
    aliases: new Set(),
    hookAliases: new Set(),
    params: Object.create(null),
    designs: Object.create(null),
    pendingDesigns: [],
    outputs: [],
    previews: [],
    voices: [],
    sequences: [],
    sequenceNames: new Set(),
    voiceNames: new Set(),
    body: Object.create(null),
    seenNonImport: false,
  };
  const id = cursor.name();
  cursor.take('{');
  cursor.statements(() => parseUnitStatement(cursor, draft));
  cursor.take('}');
  if (cursor.current.kind !== 'eof') cursor.fail('unexpected trailing source');
  resolvePendingSoundDesigns(
    draft.pendingDesigns,
    draft.designs,
    (offset, msg) => cursor.failAt(tokens.find((t) => t.span.start.offset === offset)!.span, msg),
    draft.imports.length > 0,
  );
  const { pendingDesigns, sequenceNames: _seq, voiceNames: _voices, ...unitDraft } = draft;
  return {
    ...unitDraft,
    ...(Object.keys(draft.designs).length > 0 ? { designs: draft.designs } : {}),
    ...(pendingDesigns.length > 0 ? { pendingDesigns } : {}),
    hookAliases: [...draft.hookAliases],
    id,
    report: (e: unknown) => cursor.report(e),
    [SOUND_UNIT_SOURCE]: source,
  };
};

// Syntax inspection can read larger catalogs than a recipe can instantiate.
export const checkSoundSequenceCount = (unit: SoundSourceUnit): void => {
  if (unit.sequences.length <= MAX_SOUND_SEQUENCES) return;
  try {
    list(unit.sequences, 1, MAX_SOUND_SEQUENCES, 'recipe.sequences');
  } catch (error) {
    unit.report(error);
  }
};

export const parseSoundDocument = (source: string, file = 'sound.ashfox') => {
  const unit = parseSoundUnit(source, file);
  if (unit.kind !== 'sound') throw new Error(`${file}: expected sound declaration`);
  checkSoundSequenceCount(unit);
  if (unit.imports.length > 0) throw new Error(`${file}: imports require directory compilation`);
  try {
    const voices = unit.voices.map((v) => ({ ...v.value, id: v.id })),
      sequences = unit.sequences.map((s) => ({ ...s.value, id: s.id }));
    const input = applySoundDefaults(
      { ...unit.body, id: unit.id, voices, sequences },
      unit.params,
      (m) => {
        throw new Error(m);
      },
    );
    return { recipe: readRecipe(input.raw), report: unit.report };
  } catch (error) {
    return unit.report(error);
  }
};

export const parseSoundSource = (source: string, file = 'sound.ashfox'): SoundRecipe =>
  parseSoundDocument(source, file).recipe;
