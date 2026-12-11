import assert from 'node:assert/strict';
import { csBindings } from './csharpapi';
import { closingDelimiter, executeWire, maskLiterals, type ManifestValidator } from './source';

const types = '__dict|__list|__set|__array|__rules|double|long|int|string|bool|object|var|char';
const receiver = String.raw`\b\w+(?:\[[^\[\]]+\])*`;

/** Erase generic syntax only for the CLR types supported by the harness. */
const normalizeTypes = (s: string): string =>
  s
    .replace(/\(string Key, string Kind, bool Required, object Value\)\[\]/g, '__rules')
    .replace(/Dictionary<string, (?:object|double|__rules)>/g, '__dict')
    .replace(/List<object>/g, '__list')
    .replace(/HashSet<(?:string|long)>/g, '__set')
    .replace(/(?:object|string)\[\]/g, '__array');

const primaryEnd = (s: string, start: number): number => {
  let i = start;
  while (s[i] === ' ') i++;
  if (s[i] === '(') i = closingDelimiter(s, i, '(', ')') + 1;
  else {
    const id = /^\w+/.exec(s.slice(i));
    assert.ok(id, `Unsupported C# cast operand: ${s.slice(i)}`);
    i += id[0].length;
  }
  while (i < s.length) {
    if (s[i] === '[') i = closingDelimiter(s, i, '[', ']') + 1;
    else if (s[i] === '(') i = closingDelimiter(s, i, '(', ')') + 1;
    else if (s[i] === '.') {
      const member = /^\.\w+/.exec(s.slice(i));
      assert.ok(member, `Invalid C# member: ${s.slice(i)}`);
      i += member[0].length;
    } else break;
  }
  return i;
};

const casts = (input: string): string => {
  let s = input;
  const pattern = new RegExp(`\\((${types})\\)`, 'g');
  // Innermost/rightmost first, so a following cast is a normal call operand.
  for (const match of [...input.matchAll(pattern)].reverse()) {
    const start = match.index!;
    const operand = start + match[0].length;
    const end = primaryEnd(s, operand);
    s = `${s.slice(0, start)}csCast("${match[1]}", ${s.slice(operand, end)})${s.slice(end)}`;
  }
  return s;
};

const collections = (input: string): string =>
  input
    .replace(/new __dict\(\)/g, 'csDict()')
    .replace(/new __list\(\)/g, '[]')
    .replace(/new __set\(\)/g, 'new Set()')
    .replace(new RegExp(`(${receiver})\\.TryGetValue\\(`, 'g'), 'csTryGet($1, ')
    .replace(new RegExp(`(${receiver})\\.ContainsKey\\(`, 'g'), 'csHas($1, ')
    .replace(new RegExp(`(${receiver})\\.Add\\(`, 'g'), 'csAdd($1, ')
    .replace(new RegExp(`(${receiver})\\.Count\\b`, 'g'), 'csCount($1)')
    .replace(new RegExp(`(${receiver})\\.Keys\\b`, 'g'), 'csKeys($1)')
    .replace(/\.Length\b/g, '.length')
    .replace(/\.Contains\(/g, '.has(')
    .replace(/\.TrueForAll\(/g, '.every(');

const clr = (s: string): string =>
  s
    .replace(/\bdouble\.NaN\b/g, 'NaN')
    .replace(/\bdouble\.IsNaN\(/g, 'isNaN(')
    .replace(/\bdouble\.IsInfinity\(/g, 'csIsInfinity(')
    .replace(/\bdouble\.TryParse\(/g, 'csTryParseDouble(')
    .replace(/\bint\.Parse\(/g, 'csParseInt(')
    .replace(/\bchar\.IsWhiteSpace\(/g, 'csIsWhiteSpace(')
    .replace(/\bstring\.CompareOrdinal\(/g, 'csCompareOrdinal(')
    .replace(/\b(?:CultureInfo|NumberStyles)\.(\w+)\b/g, '"$1"')
    .replace(/\bArray\.FindIndex\(/g, 'csFindIndex(')
    .replace(/\bArray\.IndexOf\(/g, 'csIndexOf(')
    .replace(/\bMath\.Floor\(/g, 'Math.floor(')
    .replace(/\bMath\.Round\(/g, 'csRound(')
    .replace(/\bMidpointRounding\.AwayFromZero\b/g, '"AwayFromZero"')
    .replace(/\bMath\.Abs\(/g, 'Math.abs(')
    .replace(new RegExp(`(${receiver})\\.Substring\\(`, 'g'), 'csSubstring($1, ')
    .replace(/\.IndexOf\(/g, '.indexOf(')
    .replace(/\.Message\b/g, '.message')
    .replace(/\.ToString\("InvariantCulture"\)/g, '.toString()');

const patterns = (s: string, locals: Set<string>): string =>
  s
    .replace(
      new RegExp(`(${receiver}) is (${types})(?: (\\w+))?`, 'g'),
      (_, value: string, type: string, name: string | undefined) => {
        if (!name) return `csIs(${value}, "${type}")`;
        locals.add(name);
        return `(csIs(${value}, "${type}") && (${name} = ${value}, true))`;
      },
    )
    .replace(new RegExp(`(${receiver}) as (${types})`, 'g'), 'csAs($1, "$2")')
    .replace(new RegExp(`\\bout (${types}) (\\w+)`, 'g'), (_, _type: string, name: string) => {
      locals.add(name);
      return `(__out => ${name} = __out)`;
    })
    .replace(/\bout _\b/g, '(__out => {})');

const foreachLoops = (input: string): string => {
  let s = input;
  const loops = [...input.matchAll(/\bforeach \(var (\w+) in /g)];
  for (const loop of loops.reverse()) {
    const start = loop.index!;
    const end = closingDelimiter(s, s.indexOf('(', start), '(', ')');
    const value = s.slice(start + loop[0].length, end);
    s = `${s.slice(0, start)}for (const ${loop[1]} of csIter(${value}))${s.slice(end + 1)}`;
  }
  return s;
};

const translateBody = (source: string, locals: Set<string>): string => {
  let s = patterns(source, locals);
  s = casts(collections(clr(s)));
  s = foreachLoops(s);
  return s
    .replace(new RegExp(`\\b(?:${types}) (\\w+)(?=\\s*[=;])`, 'g'), 'let $1')
    .replace(
      /\bcatch \(FormatException (\w+)\) \{/g,
      'catch ($1) { if (!($1 instanceof FormatException)) throw $1;',
    )
    .replace(/(?<=\d)d\b/g, '')
    .replace(/\breturn\s*\n\s*/g, 'return ')
    .replace(/(?<![=!])==(?![=])/g, '===')
    .replace(/!=(?!=)/g, '!==');
};

interface Parameters {
  readonly args: string;
  readonly output: string | undefined;
}

const parameters = (text: string): Parameters => {
  let output: string | undefined;
  const args = text
    .split(',')
    .filter(Boolean)
    .map((arg) => {
      const match = new RegExp(`^\\s*(out )?(${types}) (\\w+)\\s*$`).exec(arg);
      assert.ok(match, `Unsupported C# parameter: ${arg}`);
      if (match[1]) {
        assert.equal(output, undefined, 'Only one out parameter is supported');
        output = match[3];
        return `set_${output}`;
      }
      return match[3];
    })
    .join(', ');
  return { args, output };
};

const translateMethod = (name: string, args: string, source: string, instance: boolean): string => {
  const parsed = parameters(args);
  const locals = new Set<string>();
  let body = translateBody(source, locals);
  if (parsed.output) {
    locals.add(parsed.output);
    body = `try { ${body} } finally { set_${parsed.output}(${parsed.output}); }`;
  }
  const declarations = [...locals].map((local) => `let ${local};`).join(' ');
  const prefix = instance ? '' : 'function ';
  return `${prefix}${name}(${parsed.args}) { ${declarations} ${body} }`;
};

const initializers = (input: string): string => {
  let s = input;
  for (const match of [...s.matchAll(/new (__rules|__array|__dict) \{/g)].reverse()) {
    const start = match.index!;
    const open = start + match[0].length - 1;
    const end = closingDelimiter(s, open);
    const body = s.slice(open + 1, end);
    const value = match[1] === '__dict' ? `{${body}}` : `[${body}]`;
    s = s.slice(0, start) + value + s.slice(end + 1);
  }
  const translated = s
    .replace(/\[(__literal\d+)\] = /g, '[$1]: ')
    .replace(
      /\((__literal\d+, __literal\d+, (?:true|false), (?:__literal\d+|null|[\d.]+d|\[[^\]]*\]))\)/g,
      'csRule($1)',
    )
    .replace(/(?<=\d)d\b/g, '');
  assert.doesNotMatch(
    translated,
    /(?<!\w)\(__literal\d+, __literal\d+, (?:true|false),/,
    'Unsupported C# wire tuple initializer',
  );
  return translated;
};

const translateConstant = (type: string, name: string, source: string): string => {
  if (type === '__rules' || type === '__array') {
    assert.ok(
      source.trim().startsWith('{') && source.trim().endsWith('}'),
      `Unsupported C# array initializer: ${name}`,
    );
  }
  const value =
    type === '__rules' || type === '__array' ? `[${source.trim().slice(1, -1)}]` : source;
  return `const ${name} = ${initializers(value)};`;
};

const scopeCursor = (body: string, names: readonly string[]): string =>
  body.replace(new RegExp(`(?<![.\\w])(${names.join('|')})\\b`, 'g'), 'this.$1');

const translateCursor = (source: string): string => {
  const field = /^\s*private readonly string (\w+); private int (\w+);/.exec(source);
  assert.ok(field, 'Unsupported C# cursor fields');
  const parsed = parseMembers(source.slice(field[0].length), true);
  const names = [field[1]!, field[2]!, ...parsed.names.filter((n) => n !== 'constructor')];
  const methods = parsed.code.map((method) => {
    const open = method.indexOf('{');
    return method.slice(0, open) + scopeCursor(method.slice(open), names);
  });
  return `class JsonCursor { ${field[1]}; ${field[2]} = 0; ${methods.join('\n')} }`;
};

interface Members {
  readonly code: readonly string[];
  readonly names: readonly string[];
}

/** Parse and consume every class member, including the Unity JSON cursor itself. */
const parseMembers = (source: string, instance = false): Members => {
  let s = source.trim();
  const code: string[] = [];
  const names: string[] = [];
  while (s) {
    const constant = /^private static readonly (__rules|__array|__dict) (\w+) = ([^;]+);/.exec(s);
    const cursor = /^internal sealed class JsonCursor\s*\{/.exec(s);
    if (constant) {
      code.push(translateConstant(constant[1]!, constant[2]!, constant[3]!));
      s = s.slice(constant[0].length).trim();
    } else if (cursor) {
      const open = cursor[0].length - 1;
      const end = closingDelimiter(s, open);
      code.push(translateCursor(s.slice(open + 1, end)));
      names.push('JsonCursor');
      s = s.slice(end + 1).trim();
    } else {
      const parsed = parseMethod(s, instance);
      code.push(parsed.code);
      names.push(parsed.name);
      s = s.slice(parsed.end).trim();
    }
  }
  return { code, names };
};

const parseMethod = (source: string, instance: boolean) => {
  const signature = instance
    ? /^(?:private|public) (?:(?:object|bool|string|double|void|FormatException|__dict|__list) )?(\w+)\(([^)]*)\)\s*/
    : /^(?:private|public|internal) static (?:bool|string|double) (\w+)\(([^)]*)\)\s*/;
  const method = signature.exec(source);
  assert.ok(method, `Unsupported C# member: ${source.slice(0, 100)}`);
  const name = method[1] === 'JsonCursor' ? 'constructor' : method[1]!;
  const start = method[0].length;
  const expression = source.slice(start).startsWith('=>');
  const end = expression ? source.indexOf(';', start) : closingDelimiter(source, start);
  assert.ok(end > start, `Unclosed C# method: ${name}`);
  const body = expression
    ? `return ${source.slice(start + 2, end).trim()};`
    : source.slice(start + 1, end);
  return { name, code: translateMethod(name, method[2]!, body, instance), end: end + 1 };
};

export const unityValidator = (source: string): ManifestValidator => {
  // Keep the shared JSON cursor and record checks in the game dialect.
  const gameSource = source
    .replace(/\n        private static string ChunksError[\s\S]*?(?=\n    }\s*\n)/, '')
    .split('\n    internal static class AshfoxAmbienceWire')[0]!;
  const masked = maskLiterals(gameSource.replace(/^\s*\/\/.*$/gm, ''));
  let s = normalizeTypes(masked.code).trim();
  const output: string[] = [];
  while (s) {
    const cls = /^public static class (\w+)\s*\{/.exec(s);
    assert.ok(cls, `Unsupported C# class: ${s.slice(0, 100)}`);
    const open = cls[0].length - 1;
    const end = closingDelimiter(s, open);
    const body = parseMembers(s.slice(open + 1, end));
    output.push(
      `const ${cls[1]} = (() => { ${body.code.join('\n')} return { ${body.names.join(', ')} }; })();`,
    );
    s = s.slice(end + 1).trim();
  }
  return executeWire(
    masked.restore(output.join('\n')),
    csBindings,
    'AshfoxGameWire.ManifestError(json)',
    [
      'length',
      'every',
      'has',
      'indexOf',
      'Key',
      'Kind',
      'Required',
      'Value',
      'floor',
      'abs',
      'message',
      'Append',
      'ToString',
      'toString',
    ],
  );
};
