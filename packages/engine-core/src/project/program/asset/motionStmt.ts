import { docsHint } from '../../source/suggest';
import { schemas, readFields, choice } from '../syntax/modelReader';
import type { SourceSpan } from '../../source/contract';
import type { ProgramExpr } from '../syntax/contract';
import type {
  AssetCombatOpDecl,
  AssetCueDecl,
  AssetExpressionEntryDecl,
  AssetExpressionSlotTrackDecl,
  AssetMotionChannel,
  AssetMotionIkDecl,
  AssetPropertyDecl,
  AssetSecondaryDecl,
} from './contract';
import { join, readBraced, readProperty, type AssetReader } from './parserSupport';

export const readChannelName = (reader: AssetReader, scope: string): AssetMotionChannel =>
  choice(reader, schemas.track, 'channel', reader.id('Expected a ' + scope + ' channel.'));
export const readTargetPath = (reader: AssetReader, message: string): string => {
  const parts = [reader.id(message).value];
  while (reader.match('/')) parts.push(reader.id('Expected a target path segment.').value);
  return parts.join('/');
};

export const readMotionIk = (reader: AssetReader): AssetMotionIkDecl => {
  const start = reader.expectWord('ik', 'Expected ik.');
  const limb = reader.id('Expected ik limb name.');
  const footLocks: (readonly [ProgramExpr, ProgramExpr])[] = [];
  const close = readBraced(reader, 'ik block', () => {
    const prop = reader.id('Expected foot_lock or contact in ik block.');
    reader.expect('=', 'Expected = in foot_lock.');
    const startExpr = reader.expression();
    const endExpr = reader.match('..') ? reader.expression() : startExpr;
    reader.finish();
    readFields(
      reader,
      schemas.ik,
      [{ name: prop.value, value: startExpr, span: prop.span }],
      prop.span,
    );
    footLocks.push(Object.freeze([startExpr, endExpr] as const));
  });
  return Object.freeze({
    kind: 'motion-ik',
    limb: limb.value,
    footLocks: Object.freeze(footLocks),
    span: join(start.span, close.span),
  });
};

export const readSecondary = (reader: AssetReader): AssetSecondaryDecl => {
  const start = reader.expectWord('secondary', 'Expected secondary.');
  const targetId = reader.id('Expected chain or joint identifier.');
  reader.expect(':', 'Expected secondary target type.');
  const kindToken = reader.id('Expected chain or joint.');
  const targetKind = choice(reader, schemas.secondary, 'target', kindToken);
  const properties: AssetPropertyDecl[] = [];
  const close = readBraced(reader, 'secondary motion', () => {
    if (reader.assignment()) properties.push(readProperty(reader));
    else reader.scopeError('secondary motion');
  });
  readFields(reader, schemas.secondaryFields, properties, targetId.span);
  return Object.freeze({
    kind: 'secondary',
    targetKind,
    targetId: targetId.value,
    properties: Object.freeze(properties),
    span: join(start.span, close.span),
  });
};

const readCombatParenArgs = (reader: AssetReader, readEntry: () => void): SourceSpan => {
  if (!reader.check(')')) {
    do {
      readEntry();
    } while (reader.match(','));
  }
  const endSpan = reader.expect(')', 'Expected ).').span;
  reader.finish();
  return endSpan;
};

export const readCombatOp = (
  reader: AssetReader,
  kind: AssetCombatOpDecl['kind'],
): AssetCombatOpDecl => {
  const start = reader.expectWord(kind, `Expected ${kind}.`);
  const target =
    !reader.check('{') && !reader.check('(') ? readTargetPath(reader, 'Expected target.') : null;
  const properties: AssetPropertyDecl[] = [];
  let timeRange: readonly [ProgramExpr, ProgramExpr] | null = null;
  const inputs: AssetPropertyDecl[] = [];
  if (target !== null)
    inputs.push({
      kind: 'property',
      name: 'joint',
      value: { kind: 'name', value: target, span: start.span },
      span: start.span,
    });
  const readEntry = () => {
    const key = reader.id('Expected property name.');
    const field = key.value === 'range' ? 'at' : key.value;
    reader.expect('=', 'Expected =.');
    const value = reader.expression();
    inputs.push({ kind: 'property', name: field, value, span: key.span });
    if (!reader.match('..')) {
      properties.push(
        Object.freeze({
          kind: 'property',
          name: key.value,
          value,
          span: join(key.span, value.span),
        }),
      );
      return;
    }
    const end = reader.expression();
    if (field === 'at') timeRange = Object.freeze([value, end] as const);
    else
      reader.failSpan(
        'asset.invalid-property',
        `Range not allowed for "${key.value}".`,
        key.span,
        docsHint('animation'),
      );
  };
  const endSpan = reader.match('(')
    ? readCombatParenArgs(reader, readEntry)
    : readBraced(reader, kind, () => {
        readEntry();
        reader.finish();
      }).span;
  readFields(reader, schemas[kind], inputs, start.span, 'invalid-property', 'invalid-property');
  return Object.freeze({
    kind,
    target,
    properties: Object.freeze(properties),
    timeRange,
    span: join(start.span, endSpan),
  });
};

export const readCue = (reader: AssetReader): AssetCueDecl => {
  const start = reader.expectWord('cue', 'Expected cue.');
  const time = reader.expression();
  const endTime = reader.match('..') ? reader.expression() : null;
  const kindTok = reader.id('Expected cue kind (sound, vfx, or event).');
  const cueKind = choice(reader, schemas.cue, 'kind', kindTok);
  const nameTok = reader.current();
  if (nameTok.kind !== 'string')
    reader.fail(
      'asset.invalid-cue-name',
      'Cue name must be a quoted string.',
      nameTok,
      docsHint('animation'),
    );
  else reader.take();
  let anchor: string | null = null;
  if (reader.checkWord('at')) {
    reader.take();
    anchor = reader.id('Expected anchor name after at.').value;
  }
  const semantic = reader.checkWord('as')
    ? (reader.take(), choice(reader, schemas.cue, 'semantic', reader.id('Expected cue semantic.')))
    : undefined;
  const eventId = reader.checkWord('id')
    ? (reader.take(), reader.id('Expected cue ID.').value)
    : undefined;
  const payload: AssetPropertyDecl[] = [];
  const endSpan = reader.check('{')
    ? readBraced(reader, 'cue', () => {
        if (reader.assignment()) payload.push(readProperty(reader));
        else reader.scopeError('cue');
      }).span
    : nameTok.span;
  if (payload.length) readFields(reader, schemas.cuePayload, payload, nameTok.span);
  if (endSpan === nameTok.span) reader.finish();
  else reader.match(';');
  return Object.freeze({
    kind: 'cue',
    eventId,
    cueKind,
    semantic,
    time,
    endTime,
    name: nameTok.value,
    anchor,
    payload: Object.freeze(payload),
    span: join(start.span, endSpan),
  });
};

const readAperture = (reader: AssetReader): AssetExpressionEntryDecl['aperture'] => {
  if (!reader.checkWord('via')) return null;
  reader.take();
  reader.expect('(', 'Expected ordered aperture variants.');
  const stages: string[] = [];
  do {
    stages.push(reader.id('Expected an intermediate variant.').value);
  } while (reader.match(','));
  reader.expect(')', 'Expected ) after aperture variants.');
  const seconds = (name: string) => {
    reader.expectWord(name, 'Expected ' + name + ' duration.');
    return reader.expression();
  };
  return Object.freeze({
    stages: Object.freeze(stages),
    close: seconds('close'),
    reopen: seconds('reopen'),
    stagger: seconds('stagger'),
  });
};

const readExpressionEntry = (reader: AssetReader): AssetExpressionEntryDecl => {
  const start = reader.expectWord('at', 'Expression blocks contain at declarations.');
  const startTime = reader.expression();
  const endTime = reader.match('..') ? reader.expression() : null;
  reader.expect('=', 'Expected = after expression time.');
  const variant = reader.id('Expected expression variant identifier.');
  const aperture = readAperture(reader);
  reader.finish();
  return Object.freeze({
    kind: 'expression-entry',
    aperture,
    startTime,
    endTime,
    variant: variant.value,
    span: join(start.span, variant.span),
  });
};

export const readExpressionTrack = (reader: AssetReader): AssetExpressionSlotTrackDecl => {
  const start = reader.expectWord('expression', 'Expected expression.');
  const slot = reader.id('Expected expression slot name.').value;
  const entries: AssetExpressionEntryDecl[] = [];
  const close = readBraced(reader, 'an expression schedule', () => {
    entries.push(readExpressionEntry(reader));
  });
  return Object.freeze({
    kind: 'expression-track',
    slot,
    entries: Object.freeze(entries),
    span: join(start.span, close.span),
  });
};
