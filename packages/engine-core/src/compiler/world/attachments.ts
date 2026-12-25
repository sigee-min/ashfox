import { AMBIENT_STAGE_BITS } from '../../../../../packages/library/sdk/spec/ambient';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import type { Vec3 } from '../../model/identity';
import { failWorld } from '../../project/world/failure';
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
const decode = (raw: string, file: string, label: string, effects: object) => {
  const [preset, coords] = raw.split(':');
  if (!preset || !coords || !Object.hasOwn(effects, preset))
    return failWorld(file, ZERO_SPAN, label + ' "<preset>:x,y,z"', raw);
  const nums = coords.split(',').map(Number);
  if (nums.length !== 3 || !nums.every(Number.isFinite))
    return failWorld(file, ZERO_SPAN, label + ' finite vec3 offset', coords);
  const offset: Vec3 = [nums[0]!, nums[1]!, nums[2]!];
  return Object.freeze({ preset, offset });
};
export const propAttachments = (
  records: RecordRegistry,
  fields: Fields,
  file: string,
  effects: object,
) => {
  const fixtures = new Set(records.all('world_fixture').map((row) => row.value.asset));
  const out: Record<string, readonly { preset: string; offset: Vec3 }[]> = {};
  for (const [id, expr] of fields) {
    if (!fixtures.has(id)) failWorld(file, expr.span, 'fixture asset', id);
    const raw = readStr(fields, id, file, 'object attachments');
    const parse = (part: string) => decode(part.trim(), file, 'PropRules.' + id, effects);
    out[id] = Object.freeze(raw.split('|').map(parse));
  }
  return Object.freeze(out);
};
export const attachmentFields = (designs: ReadonlyMap<string, Fields>, file: string) => {
  return (name: string) =>
    designs.get(name) ?? failWorld(file, ZERO_SPAN, `exported design ${name}`, 'missing');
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
