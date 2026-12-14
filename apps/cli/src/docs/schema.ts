import { suggestionText, type FieldType } from '@ashfox/internal-contracts';
import { BuildFailure } from '@ashfox/asset-build';
import { describeLanguage, type LanguageDescription } from '@ashfox/engine-core';
import { formatCliResult } from '../onboarding/cli';

const unknown = (label: string, name: string, names: readonly string[]): never => {
  throw new BuildFailure(
    'docs.unknown-schema',
    `Unknown ${label} "${name}".${suggestionText(name, names)}`,
    2,
  );
};

const describeType = (type: FieldType): string => {
  if ('of' in type) {
    const limit = type.kind === 'list' ? ', max ' + type.maxItems : '';
    return type.kind + '<' + describeType(type.of) + limit + '>';
  }
  if ('values' in type) return type.kind + '(' + type.values.join('|') + ')';
  if (type.kind === 'ref') return 'ref<' + type.target + '>';
  if (type.kind === 'record') return type.schema;
  const { kind, ...constraints } = type;
  return Object.keys(constraints).length ? kind + JSON.stringify(constraints) : kind;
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
  ];
  for (const decl of language.declarations) {
    if (!decl.kinds.includes(unit.id)) continue;
    lines.push('', `${decl.id} — ${decl.doc}`);
    for (const [name, field] of Object.entries(decl.fields)) {
      const fallback = field.default === undefined ? '' : ' = ' + JSON.stringify(field.default);
      lines.push(`  ${name}${field.optional ? '?' : ''} ${describeType(field.type)}${fallback}`);
    }
  }
  lines.push(
    '',
    `ashfox docs ${kind === 'module' ? 'grammar' : kind}`,
    'ashfox docs schema [name] --json',
    '',
  );
  return lines.join('\n');
};

export const renderSchema = (args: readonly string[]): string => {
  const language = describeLanguage();
  const [first, second] = args;
  if (args.length === 2 && first === '--card' && second && !second.startsWith('-'))
    return card(language, second);
  const { schemaVersion, units, suffixes, declarations } = language;
  if (args.length === 1 && first === '--json') {
    return formatCliResult('docs', true, {
      schemaVersion,
      units,
      suffixes,
      declarations: declarations.map(({ id, doc }) => ({ id, doc })),
    });
  }
  if (args.length === 2 && second === '--json' && first && !first.startsWith('-')) {
    const decl = declarations.find(({ id }) => id === first);
    if (!decl)
      return unknown(
        'declaration',
        first,
        declarations.map(({ id }) => id),
      );
    return formatCliResult('docs', true, { schemaVersion, ...decl });
  }
  throw new BuildFailure(
    'cli.arguments',
    'Usage: ashfox docs schema [name] --json | ashfox docs schema --card <kind>',
    2,
  );
};
