import assert from 'node:assert/strict';
import { executeWire, maskLiterals, type ManifestValidator } from './source';

const kindOf = (v: unknown): string => {
  if (Array.isArray(v)) return 'TYPE_ARRAY';
  if (v === null) return 'TYPE_NIL';
  if (typeof v === 'object') return 'TYPE_DICTIONARY';
  if (typeof v === 'number') return 'TYPE_FLOAT'; // JSON.parse_string returns floating-point numbers.
  if (typeof v === 'string') return 'TYPE_STRING';
  if (typeof v === 'boolean') return 'TYPE_BOOL';
  throw new Error(`Unsupported Godot Variant: ${String(v)}`);
};

const dictionary = (v: unknown): Record<string, unknown> => {
  assert.equal(kindOf(v), 'TYPE_DICTIONARY');
  return v as Record<string, unknown>;
};

const size = (v: unknown): number => {
  if (typeof v === 'string' || Array.isArray(v)) return v.length;
  return Object.keys(dictionary(v)).length;
};

const format = (template: string, value: unknown): string => {
  const args = Array.isArray(value) ? value.slice() : [value];
  const result = template.replace(/%[sd]/g, (placeholder) => {
    assert.ok(args.length, `Missing format argument: ${template}`);
    const v: unknown = args.shift();
    return placeholder === '%d' ? String(Math.trunc(Number(v))) : String(v);
  });
  assert.equal(args.length, 0, `Unused format arguments: ${template}`);
  return result;
};

// The GDScript Variant/container operations below are language primitives, not wire rules.
const bindings = {
  ...Object.fromEntries(
    ['INT', 'FLOAT', 'ARRAY', 'DICTIONARY', 'STRING', 'BOOL'].map((k) => [
      `TYPE_${k}`,
      `TYPE_${k}`,
    ]),
  ),
  gdType: kindOf,
  gdDict: () => Object.create(null),
  float: Number,
  int: (v: number) => Math.trunc(v),
  bool: Boolean,
  is_finite: Number.isFinite,
  floorf: Math.floor,
  roundf: (v: number) => Math.sign(v) * Math.round(Math.abs(v)),
  gd_append: (v: unknown[], item: unknown) => {
    v.push(item);
  },
  absf: Math.abs,
  gd_size: size,
  gd_is_empty: (v: unknown) => size(v) === 0,
  gd_keys: (v: unknown) => Object.keys(dictionary(v)),
  gd_has: (v: unknown, key: string) =>
    Array.isArray(v) ? v.includes(key) : Object.hasOwn(dictionary(v), key),
  gd_get: (v: unknown, key: string) =>
    Object.hasOwn(dictionary(v), key) ? dictionary(v)[key] : null,
  range: (n: number) => Array.from({ length: n }, (_, i) => i),
  gd_format: format,
};

const gdExpression = (input: string): string => {
  let s = input
    .replace(/\btypeof\(/g, 'gdType(')
    .replace(/\band\b/g, '&&')
    .replace(/\bor\b/g, '||')
    .replace(/\bnot\s+/g, '!')
    .replace(/\{\}/g, 'gdDict()')
    .replace(/(?<![=!])==(?![=])/g, '===')
    .replace(/!=(?!=)/g, '!==')
    .replace(/(__literal\d+) % (\[(?:[^\[\]]|\[[^\[\]]*\])*\]|\w+)/g, 'gd_format($1, $2)')
    .replace(
      /(String\([^()]+\)|\w+(?:\[[^\[\]]+\])*)\.(size|is_empty|keys|has|get|append)\(([^()]*)\)/g,
      (_, receiver: string, method: string, args: string) =>
        `gd_${method}(${receiver}${args ? `, ${args}` : ''})`,
    );
  const ternary = /^(.*?) if (.*?) else (.*)$/.exec(s);
  if (ternary) s = `(${ternary[2]} ? ${ternary[1]} : ${ternary[3]})`;
  return s;
};

const argsOf = (parameters: string): string =>
  parameters
    .split(',')
    .filter(Boolean)
    .map((arg) => {
      const match = /^\s*(\w+)(?:: (?:Array|Dictionary|String|int|float|bool))?\s*$/.exec(arg);
      assert.ok(match, `Unsupported GDScript parameter: ${arg}`);
      return match[1];
    })
    .join(', ');

interface Statement {
  readonly js: string;
  readonly close?: string;
  readonly member?: string;
}

const gdStatement = (line: string): Statement => {
  const method = /^static func (\w+)\((.*)\) -> (?:bool|String):$/.exec(line);
  if (method)
    return { js: `function ${method[1]}(${argsOf(method[2]!)}) {`, close: '}', member: method[1] };
  const constant = /^const (\w+) := (.+)$/.exec(line);
  if (constant) return { js: `const ${constant[1]} = ${gdExpression(constant[2]!)}` };
  const variable =
    /^var (\w+)(?:: (?:Array|Dictionary|String|int|float|bool))?\s*(?::=|=) (.+)$/.exec(line);
  if (variable) return { js: `let ${variable[1]} = ${gdExpression(variable[2]!)}` };
  const branch = /^if (.+):$/.exec(line);
  if (branch) return { js: `if (${gdExpression(branch[1]!)}) {`, close: '}' };
  const loop = /^for (\w+) in (.+):$/.exec(line);
  if (loop) return { js: `for (const ${loop[1]} of ${gdExpression(loop[2]!)}) {`, close: '}' };
  const match = /^match (.+):$/.exec(line);
  if (match) return { js: `switch (${gdExpression(match[1]!)}) {`, close: '}' };
  if (/^__literal\d+:$/.test(line)) return { js: `case ${line.slice(0, -1)}: {`, close: '}' };
  if (line.startsWith('return ')) return { js: `return ${gdExpression(line.slice(7))}` };
  if (line === 'continue') return { js: line };
  if (/^\w+\.append\(.+\)$/.test(line)) return { js: gdExpression(line) };
  const assignment = /^(\w+(?:\[[^\]]+\])?) = (.+)$/.exec(line);
  if (assignment) return { js: `${assignment[1]} = ${gdExpression(assignment[2]!)}` };
  throw new Error(`Unsupported GDScript statement: ${line}`);
};

const transpileClass = (name: string, lines: readonly string[]): string => {
  const output = [`const ${name} = (() => {`];
  const members: string[] = [];
  const stack: string[] = [''];
  for (const raw of lines) {
    const indent = /^\t*/.exec(raw)![0].length;
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    while (stack.length > indent) output.push(stack.pop()!);
    assert.equal(stack.length, indent, `Unsupported GDScript indentation: ${raw}`);
    const statement = gdStatement(line);
    output.push(statement.js + (statement.close ? '' : ';'));
    if (statement.close) stack.push(statement.close);
    if (statement.member) members.push(statement.member);
  }
  while (stack.length > 1) output.push(stack.pop()!);
  output.push(`return { ${members.join(', ')} }; })();`);
  return output.join('\n');
};

export const godotValidator = (
  source: string,
  inspect: (doc: unknown) => void = () => {},
): ManifestValidator => {
  // The game dialect uses the shared record primitives; native tests cover world ingestion.
  const gameSource = source
    .replace(/\n\tstatic func _chunks_error[\s\S]*?(?=\nclass AshfoxGameWire:)/, '')
    .split('\nclass AshfoxAmbienceWire:')[0]!;
  const masked = maskLiterals(gameSource.replace(/^\t*#.*$/gm, ''));
  const parts = masked.code.split(/^class (\w+):$/m);
  assert.equal(parts.length, 5, 'Expected the two emitted Godot wire classes');
  assert.equal(parts[0]!.trim(), '');
  const translated = [
    transpileClass(parts[1]!, parts[2]!.split('\n')),
    transpileClass(parts[3]!, parts[4]!.split('\n')),
  ].join('\n');
  return executeWire(
    masked.restore(translated),
    { ...bindings, inspect },
    `(() => {
      const doc = JSON.parse(json);
      const error = AshfoxGameWire.manifest_error(doc);
      inspect(doc);
      return error;
    })()`,
    [],
  );
};
