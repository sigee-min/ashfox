import {
  scanProgram,
  expandStaticForTokens,
  afterStatement,
  HOOK_PASS_KINDS,
} from '@ashfox/internal-contracts/program';
import { parseEffect, lowerEffect } from './effects';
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
import { MAX_SOUND_SEQUENCES, list, SoundSyntaxError, SOUND_DOCS_HINT } from './validate';
import { readRecipe } from './read';
import {
  bindRoomResponse,
  bindVoiceBank,
  findBank,
  localBanks,
  isBankKind,
  parseBank,
  type BankLookup,
  type SoundBankDecl,
} from './banks';
import type { BankKind } from './contract';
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
  readonly ambience?: string;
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
  readonly banks: readonly SoundBankDecl[];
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
  'sfx',
  'outputs',
  'preview',
  'variants',
  ...Object.keys(BODY_BLOCKS),
  ...Object.keys(ROOT_SCALARS),
];

const checkExport = (cursor: SoundParser, unit: 'sound' | 'module', exported: boolean): void => {
  if (exported && unit !== 'module') cursor.fail('export applies only inside module');
  if (unit === 'module' && !exported) cursor.fail('module declarations must be exported');
};

// Reuse native recipe fields and sequences. The input names the voice slot supplied by a layer.
const parseAmbience = (cursor: SoundParser): SoundBankDecl => {
  const id = cursor.name();
  const body: Record<string, unknown> = {};
  let input: string | undefined;
  let sequence: Record<string, unknown> | undefined;
  cursor.take('{');
  cursor.statements(() => {
    const at = cursor.index;
    const key = cursor.name();
    if (key === 'input') {
      if (input) cursor.fail('duplicate input');
      cursor.take('=');
      input = cursor.name();
      cursor.take(';');
    } else if (key === 'seq') {
      if (sequence) cursor.fail('duplicate seq');
      sequence = parseSeqDecl(cursor, id, 'recipe.sequences[0]');
    } else if (['profile', 'duration', 'master', 'loop'].includes(key))
      parseSoundBodyStmt(cursor, key, at, [], [], body);
    else cursor.fail('unknown ambience field ' + key);
  });
  cursor.take('}');
  if (!input || !sequence) return cursor.fail('ambience requires input and seq');
  return { kind: 'ambience', id, value: { input, sequence, body } };
};

const parseBankItem = (
  cursor: SoundParser,
  unitKind: 'sound' | 'module',
  kind: BankKind,
  exported: boolean,
  banks: SoundBankDecl[],
): void => {
  checkExport(cursor, unitKind, exported);
  const bank = kind === 'ambience' ? parseAmbience(cursor) : parseBank(cursor, kind);
  if (findBank(banks, kind, bank.id)) cursor.fail(`duplicate ${kind} ${bank.id}`);
  banks.push(bank);
};

const parseNamedItem = (
  cursor: SoundParser,
  unitKind: 'sound' | 'module',
  kind: 'voice' | 'seq',
  exported: boolean,
  voices: SoundNamedDecl[],
  voiceNames: Set<string>,
  sequences: SoundNamedDecl[],
  sequenceNames: Set<string>,
): void => {
  checkExport(cursor, unitKind, exported);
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
    if (voiceNames.has(id)) cursor.fail(`duplicate voice ${id}`);
    voiceNames.add(id);
    cursor.markAfter(`recipe.voices[${voices.length}]`);
    let ambience: string | undefined;
    if (exported && cursor.word === 'using') {
      cursor.name();
      ambience = cursor.dotted();
    }
    voices.push({
      ...(ambience && { ambience }),
      exported,
      id,
      value: parseVoiceBlock(cursor, `voice.${id}`, sourceKind, voices.length),
    });
    return;
  }
  if (sequenceNames.has(id)) {
    const point = cursor.tokens[cursor.index - 1]!.span.end;
    cursor.failAt({ start: point, end: point }, `duplicate seq ${id}`);
  }
  sequenceNames.add(id);
  const path = `recipe.sequences[${sequences.length}]`;
  cursor.markAfter(path);
  if (sequences.length === MAX_SOUND_SEQUENCES) cursor.markAfter('recipe.sequences');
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
    sequences.push({ exported, id, value: { $seq: ref } });
    return;
  }
  sequences.push({ exported, id, value: parseSeqDecl(cursor, `sequence.${id}`, path) });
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
  outputs: SoundOutputRaw[],
  previews: SoundPreviewRaw[],
  body: Record<string, unknown>,
): void => {
  if (first === 'outputs') {
    cursor.take('=');
    cursor.take('[');
    while (cursor.symbol !== ']') {
      outputs.push({ format: cursor.name(), attributes: {} });
      if (!cursor.tryTake(',')) break;
    }
    cursor.take(']');
    cursor.take(';');
    return;
  }
  if (first === 'preview') {
    previews.push(parsePreview(cursor, keyOffset));
    return;
  }
  if (first === 'variants') {
    if (Object.hasOwn(body, 'variants')) cursor.fail('duplicate variants');
    body.variants = Object.entries(soundAssignments(cursor, 'variants')).map(([id, seed]) => ({
      id,
      seed,
    }));
    return;
  }
  if (Object.hasOwn(BODY_BLOCKS, first)) {
    const [field, fn] = BODY_BLOCKS[first]!;
    if (Object.hasOwn(body, field)) cursor.fail(`duplicate ${first}`);
    body[field] = fn(cursor);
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
  if (Object.hasOwn(body, first)) cursor.fail(`duplicate property ${first}`);
  cursor.take('=');
  if (dim === 'enum') body[first] = parseEnumIdent(cursor);
  else if (dim === 'playback') {
    if (parseEnumIdent(cursor) !== 'oneshot')
      cursor.fail('playback accepts only oneshot; use loop { ... }');
    body.playback = { kind: 'oneshot' };
  } else body[first] = parseUnitScalar(cursor, dim);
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

const parseSoundDesignDecl = (
  cursor: SoundParser,
  unitKind: 'sound' | 'module',
  pendingDesigns: PendingSoundDesign[],
): void => {
  if (unitKind !== 'module') cursor.fail('export design applies only inside module');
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
  pendingDesigns.push({ designId, fields, rawDesigns, checks });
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

const readSoundCursor = (
  source: string,
  file: string,
): {
  readonly cursor: SoundParser;
  readonly tokens: ReturnType<typeof scanProgram>['tokens'];
} => {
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
  return { cursor, tokens };
};

/** The declarations that exist only behind `export`. */
const parseExported = (
  cursor: SoundParser,
  unitKind: 'sound' | 'module',
  keyword: string,
  designs: Parameters<typeof parseSoundDesignDecl>[2],
  hookAliases: Set<string>,
): void => {
  if (keyword === 'design') parseSoundDesignDecl(cursor, unitKind, designs);
  else if (keyword === 'schema') readHookReferences(cursor, hookAliases);
  else cursor.fail('expected voice, seq, design, schema or a bank kind after export');
};

const parseSoundImport = (
  cursor: SoundParser,
  imports: SoundImportDecl[],
  aliases: Set<string>,
): void => {
  const { value: path, span: pathSpan } = cursor.read('string');
  if (cursor.name() !== 'as') cursor.fail('expected as after import path');
  const alias = cursor.name();
  const params = cursor.symbol === '{' ? parseParamBlock(cursor) : undefined;
  if (params) cursor.tryTake(';');
  else cursor.take(';');
  if (aliases.has(alias)) cursor.fail(`duplicate import alias ${alias}`);
  aliases.add(alias);
  imports.push({ path, pathSpan, alias, ...(params ? { params } : {}) });
};

const applyEffect = (
  cursor: SoundParser,
  sfx: ReturnType<typeof parseEffect> | undefined,
  body: Record<string, unknown>,
  voices: SoundNamedDecl[],
  sequences: SoundNamedDecl[],
) => {
  if (!sfx) return;
  const effect = lowerEffect(
    sfx,
    (body.playback as { kind?: string } | undefined)?.kind === 'loop',
  );
  if (sequences.length) cursor.fail('sfx supplies its own sequences');
  for (const voice of effect.voices)
    if (voices.some((v) => v.id === voice.id)) cursor.fail('duplicate voice ' + voice.id);
  voices.push(...effect.voices);
  sequences.push(...effect.sequences);
  body.sfx = effect.controls;
};

export const parseSoundUnit = (source: string, file = 'sound.ashfox'): SoundSourceUnit => {
  const { cursor, tokens } = readSoundCursor(source, file);
  const kind = cursor.name();
  if (kind !== 'sound' && kind !== 'module') return cursor.fail('expected sound or module');
  cursor.mark('recipe.id');
  const imports: SoundImportDecl[] = [];
  const aliases = new Set<string>();
  const hookAliases = new Set<string>();
  const params: Record<string, SoundParameter> = Object.create(null);
  const designs: Record<string, Record<string, ParamEntry>> = Object.create(null);
  const pendingDesigns: PendingSoundDesign[] = [];
  const outputs: SoundOutputRaw[] = [];
  const previews: SoundPreviewRaw[] = [];
  const voices: SoundNamedDecl[] = [];
  const sequences: SoundNamedDecl[] = [];
  const banks: SoundBankDecl[] = [];
  const sequenceNames = new Set<string>();
  const voiceNames = new Set<string>();
  const body: Record<string, unknown> = Object.create(null);
  let sfx: ReturnType<typeof parseEffect> | undefined;
  let seenNonImport = false;
  const id = cursor.name();
  cursor.take('{');
  cursor.statements(() => {
    const keyOffset = cursor.index;
    const first = cursor.name();
    if (first === 'import') {
      if (seenNonImport) cursor.fail('imports must appear at top of block');
      parseSoundImport(cursor, imports, aliases);
      return;
    }
    seenNonImport = true;
    const exported = first === 'export';
    const keyword = exported ? cursor.name() : first;
    if (keyword === 'voice' || keyword === 'seq')
      parseNamedItem(cursor, kind, keyword, exported, voices, voiceNames, sequences, sequenceNames);
    else if (keyword === 'ambience' || isBankKind(keyword))
      parseBankItem(cursor, kind, keyword, exported, banks);
    else if (exported) parseExported(cursor, kind, keyword, pendingDesigns, hookAliases);
    else if (keyword === 'params') parseParamBlock(cursor, params);
    else if (HOOK_PASS_KINDS.has(keyword)) readHookReferences(cursor, hookAliases);
    else if (kind === 'module')
      cursor.fail('module allows only import, params and export declarations');
    else if (keyword === 'sfx') {
      sfx = parseEffect(cursor, !!sfx);
    } else parseSoundBodyStmt(cursor, keyword, keyOffset, outputs, previews, body);
  });
  cursor.take('}');
  if (cursor.current.kind !== 'eof') cursor.fail('unexpected trailing source');
  applyEffect(cursor, sfx, body, voices, sequences);
  resolvePendingSoundDesigns(
    pendingDesigns,
    designs,
    (offset, msg) => cursor.failAt(tokens.find((t) => t.span.start.offset === offset)!.span, msg),
    imports.length > 0,
  );
  return {
    kind,
    id,
    imports,
    hookAliases: [...hookAliases],
    params,
    ...(Object.keys(designs).length > 0 ? { designs } : {}),
    ...(pendingDesigns.length > 0 ? { pendingDesigns } : {}),
    outputs,
    previews,
    voices,
    sequences,
    banks,
    body,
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

export const parseSoundDocument = (source: string, file = 'sound.ashfox', shared?: BankLookup) => {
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
    const lookup = localBanks(unit.banks, shared);
    const { raw } = input;
    const bound = (raw.voices as Record<string, unknown>[]).map((v) => bindVoiceBank(v, lookup));
    const scoring = lookup('scoring', String(raw.profile));
    const recipe = readRecipe({
      ...raw,
      ...(raw.space ? { space: bindRoomResponse(raw.space, lookup) } : {}),
      voices: bound,
      ...(scoring && { scoring }),
    });
    return { recipe, report: unit.report };
  } catch (error) {
    return unit.report(error);
  }
};
