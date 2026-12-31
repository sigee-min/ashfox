import { suggestionText, type FieldType } from '@ashfox/internal-contracts';
import { BuildFailure } from '@ashfox/asset-build';
import { describeLanguage, type LanguageDescription } from '@ashfox/engine-core';
import { parseCliArgs } from '../commands/args';
import { CLI_USAGE } from '../commands/usage';
import { formatCliResult } from '../diagnostics';

const unknown = (label: string, name: string, names: readonly string[]): never => {
  throw new BuildFailure(
    'docs.unknown-schema',
    `Unknown ${label} "${name}".${suggestionText(name, names)}`,
    2,
  );
};

// Cards show the shape. The declaration JSON carries bounds, enum members and defaults.
const describeType = (type: FieldType): string => {
  if ('of' in type) return type.kind + '<' + describeType(type.of) + '>';
  if (type.kind === 'record') return type.schema;
  if (type.kind === 'ref') return type.target;
  return type.kind;
};

// Neighbouring keys that share a stem write it once, to keep the module card in its budget.
const foldStems = (fields: readonly string[]): string[] => {
  const runs: { stem?: string; mark: string; tails: string[] }[] = [];
  for (const field of fields) {
    const [, stem, tail = field, mark = ''] = /^(.+)_([^_?]+)(\??)$/u.exec(field) ?? [];
    const run = runs.at(-1);
    if (stem && run?.stem === stem && run.mark === mark) run.tails.push(tail);
    else runs.push({ stem, mark, tails: [tail] });
  }
  return runs.map(({ stem, mark, tails }) => {
    const tail = tails.length > 1 ? `{${tails.join(',')}}` : tails[0]!;
    return (stem ? `${stem}_${tail}` : tail) + mark;
  });
};

const card = (language: LanguageDescription, kind: string): string => {
  const unit = language.units.find(({ id }) => id === kind);
  if (!unit)
    return unknown(
      'unit',
      kind,
      language.units.map(({ id }) => id),
    );
  const lines = [
    'ashfox 1',
    `${unit.id} Name { … }`,
    unit.doc,
    `Units: ${Object.entries(language.suffixes)
      .filter(([key]) => key)
      .map(([key, value]) => key + '=' + value)
      .join(' ')}`,
    'Keys: ?=optional a_{b,c}=a_b,a_c',
  ];
  // The module card lists keys alone: a type label on each line would not fit its budget.
  const typed = kind !== 'module';
  for (const decl of language.declarations) {
    if (!decl.kinds.includes(unit.id)) continue;
    lines.push('', `${decl.id} — ${decl.doc}`);
    const groups = new Map<string, string[]>();
    for (const [name, field] of Object.entries(decl.fields)) {
      const type = typed ? describeType(field.type) : '';
      const fields = groups.get(type) ?? [];
      fields.push(field.optional ? name + '?' : name);
      groups.set(type, fields);
    }
    for (const [type, fields] of groups)
      lines.push(`  ${type && type + ': '}${foldStems(fields).join(', ')}`);
    // A block without fields ends here, so that the next one's keys are not read as its own.
    if (!groups.size) lines.push('');
  }
  lines.push(
    '',
    `ashfox docs ${kind === 'module' ? 'grammar' : kind}`,
    'ashfox docs schema [name] --json',
    '',
  );
  return lines.join('\n');
};

const SCHEMA_USAGE = 'Usage: ashfox docs schema [name] --json | ashfox docs schema --card <kind>';

export const renderSchema = (args: readonly string[]): string => {
  const { flags, values, positionals } = parseCliArgs(args, {
    options: CLI_USAGE.docs.schema,
    startIndex: 0,
    onUnknown: () => SCHEMA_USAGE,
    onDuplicate: () => SCHEMA_USAGE,
    onMissing: () => SCHEMA_USAGE,
  });
  const language = describeLanguage();
  const cardKind = values['--card'];
  const json = flags.has('--json');
  if (cardKind && !json && positionals.length === 0 && !cardKind.startsWith('-'))
    return card(language, cardKind);
  if (!json || cardKind !== undefined) throw new BuildFailure('cli.arguments', SCHEMA_USAGE, 2);
  const { schemaVersion, units, suffixes, declarations } = language;
  if (positionals.length === 0) {
    return formatCliResult('docs', true, {
      schemaVersion,
      units,
      suffixes,
      declarations: declarations.map(({ id, doc }) => ({ id, doc })),
    });
  }
  const target = positionals[0];
  if (positionals.length !== 1 || args[1] !== '--json' || !target || target.startsWith('-'))
    throw new BuildFailure('cli.arguments', SCHEMA_USAGE, 2);
  const decl = declarations.find(({ id }) => id === target);
  if (!decl)
    return unknown(
      'declaration',
      target,
      declarations.map(({ id }) => id),
    );
  return formatCliResult('docs', true, { schemaVersion, ...decl });
};
