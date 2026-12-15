import { AMBIENT_STAGE_BITS } from '../../../../../packages/library/sdk/spec/ambient';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import type { SourceSpan } from '../../project/source/contract';
import type { Vec3 } from '../../model/identity';
import { failWorld } from '../../project/world/parseSpec';
import type { RecordRegistry } from '../../project/stdlib/records';
import { ZERO_SPAN } from './presetScope';

type Fields = ReadonlyMap<string, AshfoxExpr>;
export const readStr = (fields: Fields, key: string, file: string, design: string) => {
  const expr = fields.get(key);
  if (expr?.kind === 'string') return expr.value;
  const span = expr?.span ?? ZERO_SPAN;
  return failWorld(file, span, design + '.' + key + ' string', expr?.kind ?? 'missing');
};
const bits: Readonly<Record<string, number>> = AMBIENT_STAGE_BITS;
export const stageMaskFor = (
  stages: string | readonly string[],
  file: string,
  label: string,
  span = ZERO_SPAN,
) => {
  const effect = typeof stages === 'string';
  const tokens = effect ? stages.split(',').map((s) => s.trim()) : stages;
  const expected = label + (effect ? ' stage token (day|dusk|night)' : ' stage token');
  let mask = 0;
  for (const token of tokens) {
    const allowed = effect ? ['day', 'dusk', 'night'].includes(token) : token !== 'all';
    if (!allowed || !Number.isInteger(bits[token]))
      failWorld(file, span, expected, token || (effect ? stages : ''));
    mask |= bits[token]!;
  }
  return mask;
};
export const ruleComponents = (
  raw: string,
  count: number,
  file: string,
  span: SourceSpan,
  label: string,
) => {
  const parts = raw.split(':');
  const preset = parts[0]!;
  if (parts.length !== count || parts.some((part) => !part.trim()))
    return failWorld(
      file,
      span,
      `${label} with ${count} nonempty colon-separated components starting with a preset`,
      raw,
    );
  return { preset, parts };
};

const decode = (raw: string, file: string, span: SourceSpan, label: string, effects?: object) => {
  const [preset, coords] = effects
    ? raw.split(':')
    : ruleComponents(raw, 2, file, span, label).parts;
  if (!preset || !coords || (effects && !Object.hasOwn(effects, preset)))
    return failWorld(file, span, label + ' "<preset>:x,y,z"', raw);
  const nums = coords.split(',').map((n) => (!effects && !n.trim() ? NaN : Number(n)));
  if (nums.length !== 3 || !nums.every(Number.isFinite))
    return failWorld(file, span, label + ' finite vec3 offset', effects ? coords : raw);
  const offset: Vec3 = [nums[0]!, nums[1]!, nums[2]!];
  return Object.freeze({ preset, offset });
};
export const propAttachments = (
  records: RecordRegistry,
  fields: Fields,
  file: string,
  effects?: object,
) => {
  const fixtures = new Set(records.all('world_fixture').map((row) => row.value.asset));
  const out: Record<string, readonly { preset: string; offset: Vec3 }[]> = {};
  for (const [id, expr] of fields) {
    if (!fixtures.has(id)) failWorld(file, expr.span, 'fixture asset', id);
    const raw = readStr(fields, id, file, effects ? 'object attachments' : 'props attachments');
    const label = 'PropRules.' + id;
    const span = effects ? ZERO_SPAN : expr.span;
    const parse = (part: string) => decode(part.trim(), file, span, label, effects);
    out[id] = Object.freeze(raw.split('|').map(parse));
  }
  return Object.freeze(out);
};
export const attachmentFields =
  (designs: ReadonlyMap<string, Fields>, file: string, audio?: object) => (name: string) => {
    const fields = designs.get(name);
    if (!fields) return failWorld(file, ZERO_SPAN, `exported design ${name}`, 'missing');
    if (!audio) return fields;
    for (const [key, expr] of fields) {
      for (const item of readStr(fields, key, file, name).split('|')) {
        const id = item.trim().split(':')[0]!;
        if (!Object.hasOwn(audio, id))
          failWorld(file, expr.span, name + '.' + key + ' ambience preset', id, Object.keys(audio));
      }
    }
    return fields;
  };
export const attachmentLayout = <V>(
  entries: readonly { readonly file: string; readonly value: V }[],
  file: string,
): V => {
  const rows = entries.filter((r) => r.file === file);
  if (rows.length !== 1)
    return failWorld(file, ZERO_SPAN, 'one attachment layout', String(rows.length));
  return rows[0]!.value;
};
