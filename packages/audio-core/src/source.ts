import { expandSoundSource } from '@ashfox/internal-contracts/program';
import { roundedScalar } from './scalar';
import { SOUND_SOURCE_KINDS } from './readSource';
import {
  createLineTable,
  exceedsUtf8ByteLimit,
  spanInLineTable,
  type DesignAstExpr,
  type LineTableSpan,
} from '@ashfox/internal-contracts';
import type { SoundRecipe } from './contract';
import { MAX_SOUND_SEQUENCES, list } from './validate';
import { readRecipe } from './read';
import { choices, RETIRED_SYNTAX } from '@ashfox/internal-contracts';
import { applySoundDefaults, parseParamBlock, type SoundParameter } from './soundParams';
import { SoundCursor, parseEnumIdent, soundAssignments } from './sourceBlock';
import { parseUnitScalar, readNumberAndUnit, type ParamEntry, type UnitDim } from './soundUnits';
import {
  literalEntryToDesignAst,
  parseSoundDesignCheckExpr,
  parseSoundDesignFieldExpr,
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
import { HOOK_DECL_KEYWORDS, skipHookDeclaration } from './hookSkip';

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
export interface SoundSourceUnit {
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

interface SoundPreviewDraft {
  readonly name: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly offsets: Readonly<Record<string, readonly [number, number]>>;
}

const parsePreview = (cursor: SoundCursor, start: number): SoundPreviewDraft => {
  const name = cursor.peek() !== '{' ? cursor.name() : 'default';
  cursor.take('{');
  const out: Record<string, unknown> = {};
  const offsets: Record<string, readonly [number, number]> = Object.create(null);
  cursor.statements(() => {
    const fieldStart = cursor.offset;
    const k = cursor.name();
    if (Object.hasOwn(out, k)) cursor.fail(`duplicate field ${k}`);
    cursor.take('=');
    const next = cursor.peek();
    if (k === 'size') {
      cursor.take('(');
      const w = roundedScalar(parseUnitScalar(cursor, 'raw'));
      cursor.take(',');
      out[k] = [w, roundedScalar(parseUnitScalar(cursor, 'raw'))];
      cursor.take(')');
    } else if (next === '"') out[k] = cursor.stringLiteral();
    else if (!/^[a-zA-Z_]/.test(next)) out[k] = roundedScalar(parseUnitScalar(cursor, 'raw'));
    else {
      const w = cursor.dotted();
      out[k] = w === 'true' ? true : w === 'false' ? false : w;
    }
    cursor.take(';');
    offsets[k] = [fieldStart, cursor.offset];
  });
  cursor.take('}');
  offsets[''] = [start, cursor.offset];
  return { name, properties: out, offsets };
};

const locateSoundPreviews = (
  previews: readonly SoundPreviewDraft[],
  source: string,
): readonly SoundPreviewRaw[] => {
  if (!previews.length) return [];
  const lines = createLineTable(source);
  return previews.map(({ name, properties, offsets }) => ({
    name,
    properties,
    fieldSpans: Object.fromEntries(
      Object.entries(offsets).map(([key, [start, end]]) => [
        key,
        spanInLineTable(lines, start, end),
      ]),
    ),
  }));
};

const parseOutputsDecl = (cursor: SoundCursor): SoundOutputRaw[] => {
  if (!cursor.tryTake('='))
    cursor.fail(
      'outputs requires "= [...];" in ashfox 1',
      undefined,
      undefined,
      'sound.legacy-syntax',
    );
  cursor.take('[');
  const out: SoundOutputRaw[] = [];
  while (cursor.peek() !== ']') {
    out.push({ format: cursor.name(), attributes: {} });
    if (!cursor.tryTake(',')) break;
  }
  cursor.take(']');
  cursor.take(';');
  return out;
};

interface SoundUnitDraft {
  readonly kind: 'sound' | 'module';
  readonly imports: SoundImportDecl[];
  readonly aliases: Set<string>;
  readonly params: Record<string, SoundParameter>;
  readonly designs: Record<string, Record<string, ParamEntry>>;
  readonly pendingDesigns: PendingSoundDesign[];
  readonly outputs: SoundOutputRaw[];
  readonly previews: SoundPreviewDraft[];
  readonly voices: SoundNamedDecl[];
  readonly sequences: SoundNamedDecl[];
  readonly sequenceNames: Set<string>;
  readonly voiceNames: Set<string>;
  readonly body: Record<string, unknown>;
  seenNonImport: boolean;
}

const checkExportScope = (cursor: SoundCursor, exported: boolean, draft: SoundUnitDraft): void => {
  if (exported && draft.kind !== 'module') cursor.fail('export applies only inside module');
  if (draft.kind === 'module' && !exported) cursor.fail('module declarations must be exported');
};

const parseVoiceDecl = (cursor: SoundCursor, exported: boolean, draft: SoundUnitDraft): void => {
  checkExportScope(cursor, exported, draft);
  const id = cursor.name();
  if (!cursor.tryTake(':'))
    cursor.fail(
      'voice requires ": <type>" in ashfox 1',
      undefined,
      undefined,
      'sound.legacy-syntax',
    );
  const rawType = cursor.name();
  if (rawType === 'resonator')
    cursor.fail('resonator is removed', undefined, undefined, 'sound.legacy-source');
  const sourceKind = SOUND_SOURCE_KINDS.includes(rawType)
    ? rawType
    : cursor.fail(
        `unknown voice source type "${rawType}"`,
        undefined,
        choices(rawType, SOUND_SOURCE_KINDS),
      );
  if (draft.voiceNames.has(id)) cursor.fail(`duplicate voice ${id}`);
  draft.voiceNames.add(id);
  cursor.spans.set(`recipe.voices[${draft.voices.length}]`, cursor.offset);
  draft.voices.push({
    exported,
    id,
    value: parseVoiceBlock(cursor, `voice.${id}`, sourceKind, draft.voices.length),
  });
};

const parseSeqNamed = (cursor: SoundCursor, exported: boolean, draft: SoundUnitDraft): void => {
  checkExportScope(cursor, exported, draft);
  const id = cursor.name();
  if (draft.sequenceNames.has(id)) cursor.fail(`duplicate seq ${id}`);
  draft.sequenceNames.add(id);
  const path = `recipe.sequences[${draft.sequences.length}]`;
  cursor.spans.set(path, cursor.offset);
  if (draft.sequences.length === MAX_SOUND_SEQUENCES)
    cursor.spans.set('recipe.sequences', cursor.offset);
  if (cursor.tryTake('=')) {
    // `seq <id> = alias.seq_id;` instantiates an exported module sequence in the owning unit.
    if (exported)
      cursor.fail('export seq requires a body', undefined, undefined, 'sound.seq-reference');
    const ref = cursor.dotted();
    if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(ref)) {
      cursor.fail(
        `expected alias.seq_id, got "${ref}"`,
        undefined,
        undefined,
        'sound.seq-reference',
      );
    }
    cursor.take(';');
    draft.sequences.push({ exported, id, value: { $seq: ref } });
    return;
  }
  draft.sequences.push({ exported, id, value: parseSeqDecl(cursor, `sequence.${id}`, path) });
};

const BODY_BLOCKS: Record<string, readonly [string, (c: SoundCursor) => Record<string, unknown>]> =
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

const parseSoundScalar = (
  cursor: SoundCursor,
  first: string,
  keyOffset: number,
  draft: SoundUnitDraft,
): void => {
  const key = first,
    dim = ROOT_SCALARS[first]!;
  cursor.spans.set(`recipe.${key}`, keyOffset);
  if (Object.hasOwn(draft.body, key)) cursor.fail(`duplicate property ${first}`);
  cursor.take('=');
  if (dim === 'enum') draft.body[key] = parseEnumIdent(cursor);
  else if (dim === 'playback') {
    if (parseEnumIdent(cursor) !== 'oneshot')
      cursor.fail('playback accepts only oneshot; use loop { ... }');
    draft.body.playback = { kind: 'oneshot' };
  } else draft.body[key] = parseUnitScalar(cursor, dim);
  cursor.take(';');
};

const SOUND_BODY_KEYS = [
  'outputs',
  'preview',
  'variants',
  ...Object.keys(BODY_BLOCKS),
  ...Object.keys(ROOT_SCALARS),
];

const parseSoundBodyStmt = (
  cursor: SoundCursor,
  first: string,
  keyOffset: number,
  draft: SoundUnitDraft,
): void => {
  if (Object.hasOwn(RETIRED_SYNTAX.sound, first))
    cursor.fail(
      `"${first}" is removed in ashfox 1`,
      undefined,
      {
        actual: first,
        expected: { type: 'sound', fields: SOUND_BODY_KEYS },
        suggestions: [RETIRED_SYNTAX.sound[first]!],
      },
      'sound.legacy-syntax',
    );
  if (first === 'outputs') draft.outputs.push(...parseOutputsDecl(cursor));
  else if (first === 'preview') draft.previews.push(parsePreview(cursor, keyOffset));
  else if (first === 'variants') {
    if (Object.hasOwn(draft.body, 'variants')) cursor.fail('duplicate variants');
    draft.body.variants = Object.entries(soundAssignments(cursor, 'variants')).map(
      ([id, seed]) => ({ id, seed }),
    );
  } else if (Object.hasOwn(BODY_BLOCKS, first)) {
    const [field, fn] = BODY_BLOCKS[first]!;
    if (Object.hasOwn(draft.body, field)) cursor.fail(`duplicate ${first}`);
    draft.body[field] = fn(cursor);
  } else if (Object.hasOwn(ROOT_SCALARS, first)) parseSoundScalar(cursor, first, keyOffset, draft);
  else cursor.fail(`unknown recipe field "${first}"`, undefined, choices(first, SOUND_BODY_KEYS));
};

const parseSoundImport = (cursor: SoundCursor, draft: SoundUnitDraft): void => {
  if (draft.seenNonImport) cursor.fail('imports must appear at top of block');
  const { value: p, span: pathSpan } = cursor.stringWithSpan();
  if (cursor.name() !== 'as') cursor.fail('expected as after import path');
  const alias = cursor.name(),
    params = cursor.peek() === '{' ? parseParamBlock(cursor) : undefined;
  if (params) cursor.tryTake(';');
  else cursor.take(';');
  if (draft.aliases.has(alias)) cursor.fail(`duplicate import alias ${alias}`);
  draft.aliases.add(alias);
  draft.imports.push({ path: p, pathSpan, alias, ...(params ? { params } : {}) });
};

const parseDesignWordValue = (cursor: SoundCursor): ParamEntry | null => {
  const w = cursor.name();
  if (cursor.peek() !== ';') return null;
  if (w === 'true') return { value: true };
  if (w === 'false') return { value: false };
  return { value: w };
};

const parseDesignFieldValue = (cursor: SoundCursor): ParamEntry | null => {
  const next = cursor.peek();
  if (next === '#') return { value: cursor.match(/^#[0-9a-fA-F]{6}/, 'expected color') };
  if (next === '"') return { value: cursor.stringLiteral() };
  if (/^[a-zA-Z_]/.test(next)) return parseDesignWordValue(cursor);
  if (!/^[-+0-9.]/.test(next)) return null;
  const { num, unit } = readNumberAndUnit(cursor);
  return cursor.peek() === ';' ? { value: Number(num), ...(unit ? { unit } : {}) } : null;
};

const readToSemicolon = (cursor: SoundCursor): string => {
  const start = cursor.offset;
  while (cursor.peek() !== ';' && cursor.peek() !== '}' && cursor.peek() !== '') {
    if (cursor.peek() === '"') cursor.stringLiteral();
    else cursor.offset += 1;
  }
  const raw = cursor.source.slice(start, cursor.offset).trim();
  cursor.take(';');
  return raw;
};

const parseSoundDesignDecl = (cursor: SoundCursor, draft: SoundUnitDraft): void => {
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
      cursor.space();
      checks.push(parseSoundDesignCheckExpr(name, cursor.offset, readToSemicolon(cursor)));
      return;
    }
    cursor.take(':');
    const fieldType = cursor.name();
    if (cursor.tryTake('<')) {
      cursor.name();
      cursor.take('>');
    }
    cursor.take('=');
    cursor.space();
    const valStart = cursor.offset;
    const val = parseDesignFieldValue(cursor);
    if (val !== null && cursor.tryTake(';')) {
      fields[field] = val;
      rawDesigns[field] =
        typeof val.value === 'number'
          ? parseSoundDesignFieldExpr(
              cursor.source.slice(valStart, cursor.offset - 1),
              fieldType,
              valStart,
            )
          : literalEntryToDesignAst(val, fieldType, valStart);
      return;
    }
    cursor.offset = valStart;
    rawDesigns[field] = parseSoundDesignFieldExpr(readToSemicolon(cursor), fieldType, valStart);
  });
  cursor.take('}');
  draft.pendingDesigns.push({ designId, fields, rawDesigns, checks });
};

const parseUnitStatement = (
  cursor: SoundCursor,
  draft: SoundUnitDraft & { readonly hookAliases: Set<string> },
): void => {
  cursor.space();
  const keyOffset = cursor.offset,
    first = cursor.name();
  if (first === 'import') {
    parseSoundImport(cursor, draft);
    return;
  }
  draft.seenNonImport = true;
  if (first === 'params') parseParamBlock(cursor, draft.params);
  else if (first === 'voice') parseVoiceDecl(cursor, false, draft);
  else if (first === 'seq') parseSeqNamed(cursor, false, draft);
  else if (HOOK_DECL_KEYWORDS.has(first)) skipHookDeclaration(cursor, draft.hookAliases);
  else if (first === 'export') {
    const k = cursor.name();
    if (k === 'voice') parseVoiceDecl(cursor, true, draft);
    else if (k === 'seq') parseSeqNamed(cursor, true, draft);
    else if (k === 'design') parseSoundDesignDecl(cursor, draft);
    else if (k === 'schema') skipHookDeclaration(cursor, draft.hookAliases);
    else cursor.fail('expected voice, seq, design, or schema after export');
  } else if (draft.kind === 'module')
    cursor.fail('module allows only import, params, and export voice/seq/design/schema');
  else parseSoundBodyStmt(cursor, first, keyOffset, draft);
};

const MAX_SOUND_SOURCE_BYTES = 262144;

export const parseSoundUnit = (source: string, file = 'sound.ashfox'): SoundSourceUnit => {
  if (exceedsUtf8ByteLimit(source, MAX_SOUND_SOURCE_BYTES))
    new SoundCursor('', file).fail('sound source exceeds 256 KiB');
  source = expandSoundSource(source, (issue) => {
    const original = new SoundCursor(source, file);
    original.offset = issue.span.start.offset;
    return original.fail(issue.message, issue.hint, issue, issue.code);
  });
  const cursor = new SoundCursor(source, file);
  for (const tok of ['ashfox', '1']) {
    cursor.take(tok);
    if (!/^(?:\s|\/\/|\/\*)/u.test(source.slice(cursor.offset)))
      cursor.fail('expected "ashfox 1" header with whitespace');
  }
  const rawKind = cursor.name();
  if (rawKind !== 'sound' && rawKind !== 'module') cursor.fail('expected sound or module');
  cursor.space();
  cursor.spans.set('recipe.id', cursor.offset);
  const draft: SoundUnitDraft & { readonly hookAliases: Set<string> } = {
    kind: rawKind === 'module' ? 'module' : 'sound',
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
  if (cursor.peek() !== '') cursor.fail('unexpected trailing source');
  resolvePendingSoundDesigns(
    draft.pendingDesigns,
    draft.designs,
    (offset, msg): never => {
      cursor.offset = offset;
      return cursor.fail(msg);
    },
    draft.imports.length > 0,
  );
  const { pendingDesigns, sequenceNames: _seq, voiceNames: _voices, ...unitDraft } = draft;
  return {
    ...unitDraft,
    previews: locateSoundPreviews(draft.previews, source),
    ...(Object.keys(draft.designs).length > 0 ? { designs: draft.designs } : {}),
    ...(pendingDesigns.length > 0 ? { pendingDesigns } : {}),
    hookAliases: [...draft.hookAliases],
    id,
    report: (e: unknown) => cursor.report(e),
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
