import { declFailure, RETIRED_SYNTAX } from '@ashfox/internal-contracts';
import type { ProgramToken } from '@ashfox/internal-contracts/program';
import type { SourceDiagnostic } from '../../source/contract';

type Tokens = readonly ProgramToken[];
const rows = RETIRED_SYNTAX.declaration;
const simple = (tokens: Tokens, i: number, depth: number) => {
  const key = tokens[i]!.value;
  const name = tokens[i + 1]?.value;
  const modifier = tokens[i + 2]?.value;
  if (!name || !modifier) return;
  if ((key === 'motion' && modifier === 'for') || (key === 'skeleton' && modifier === 'implements'))
    return { row: key + ' ' + modifier, name, end: i + 2 };
  if (
    (name === 'contract' || key === 'secondary') &&
    Object.hasOwn(rows, key + ' ' + name) &&
    tokens[i + 3]?.value === '{'
  )
    return { row: key + ' ' + name, name: modifier, end: i + 2 };
  if (
    depth === 1 &&
    modifier === '{' &&
    Object.hasOwn(rows, key) &&
    (key !== 'palette' || tokens[i - 1]?.value === 'export')
  )
    return { row: key, name, end: i + 1 };
};

const chart = (tokens: Tokens, i: number) => {
  const layout = tokens[i + 2]?.value;
  if (layout !== 'box' && layout !== 'flat') return;
  let end = i + 3;
  const base: string[] = [];
  if (tokens[end]?.value === ':') {
    base.push(' : ');
    end++;
    while (tokens[end]?.kind === 'identifier' || tokens[end]?.value === '.')
      base.push(tokens[end++]!.value);
  }
  if (tokens[end]?.value === '{')
    return { row: 'chart ' + layout, name: tokens[i + 1]!.value, base: base.join(''), end };
};

const field = (text: string, stamp: boolean) =>
  (stamp ? text.replace(/\s*:\s*/u, ' = ') : text) + ';';
const delimiter = (token: string) => ('([{'.includes(token) ? 1 : ')]}'.includes(token) ? -1 : 0);
const argumentsAt = (tokens: Tokens, start: number, source: string, stamp: boolean) => {
  const parts: string[] = [];
  let depth = 0,
    first = start + 1;
  for (let i = first; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== 'symbol') continue;
    if (t.value === ';') break;
    if (depth === 0 && [',', ')'].includes(t.value)) {
      const text = source.slice(tokens[first]!.span.start.offset, t.span.start.offset).trim();
      if (text) parts.push(field(text, stamp));
      if (t.value === ')') return { args: parts.join(' '), end: i + 1 };
      first = i + 1;
    } else depth += delimiter(t.value);
  }
};

const invocation = (tokens: Tokens, i: number, source: string) => {
  const key = tokens[i]!.value;
  let end = i + 2;
  while (tokens[end]?.value === '.') end += 2;
  const type = tokens
    .slice(i + 1, end)
    .map((t) => t.value)
    .join('');
  const call =
    tokens[end]?.value === '(' ? argumentsAt(tokens, end, source, key === 'stamp') : undefined;
  if (call) end = call.end;
  const alias = tokens[end]?.value === 'as' ? tokens[end + 1]?.value : undefined;
  if (alias) end += 2;
  if (tokens[end]?.value !== '{' || (!call && !alias)) return;
  return {
    row: alias ? 'use as' : key + '()',
    type,
    name: alias ?? type,
    args: call?.args ?? '',
    end,
  };
};

const layer = (tokens: Tokens, i: number, source: string) => {
  const start = i + (tokens[i + 2]?.value === ':' ? 4 : 2);
  if (tokens[start]?.value !== '(') return;
  const call = argumentsAt(tokens, start, source, false);
  if (!call || !['{', ';'].includes(tokens[call.end]?.value ?? '')) return;
  const name = source
    .slice(tokens[i + 1]!.span.start.offset, tokens[start]!.span.start.offset)
    .trimEnd();
  const args = call.args + (tokens[call.end]!.value === ';' ? ' }' : '');
  return { row: 'layer()', name, args, end: call.end };
};

interface Change {
  row: string;
  name: string;
  end: number;
  args?: string;
  base?: string;
  type?: string;
}
const header = (tokens: Tokens, i: number, depth: number, source: string): Change | undefined => {
  const key = tokens[i]!.value;
  if (key === 'layer') return layer(tokens, i, source);
  if (key === 'chart') return chart(tokens, i);
  if (key === 'use' || (tokens[i + 2]?.value === '(' && (key === 'component' || key === 'stamp')))
    return invocation(tokens, i, source);
  if (tokens[2]?.value === 'world' && tokens[i + 1]?.value === 'as' && tokens[i + 3]?.value === '{')
    return { row: 'building as', name: tokens[i + 2]!.value, type: key, end: i + 3 };
  return simple(tokens, i, depth);
};

export const retiredHeaders = (tokens: Tokens, source: string) => {
  const diagnostics: SourceDiagnostic[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length && diagnostics.length < 20; i++) {
    const token = tokens[i]!;
    if (token.kind === 'symbol' && token.value === '{') depth++;
    if (token.kind === 'symbol' && token.value === '}') depth--;
    if (
      token.kind !== 'identifier' ||
      !['{', '}', ';', 'export'].includes(tokens[i - 1]?.value ?? '')
    )
      continue;
    const change = header(tokens, i, depth, source);
    if (!change) continue;
    const span = { start: token.span.start, end: tokens[change.end]!.span.end };
    const replacement = rows[change.row]!.replace(
      /\$(name|base|type|args)/gu,
      (_, key: keyof Change) => String(change[key] ?? ''),
    ).trimEnd();
    diagnostics.push(
      declFailure('program.retired-syntax', 'Replace this header with ' + replacement, span, {
        actual: change.row,
        fix: { span, replacement },
      }),
    );
  }
  return diagnostics;
};
