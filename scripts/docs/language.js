'use strict';
const fs = require('node:fs');
const path = require('node:path');
const start = '<!-- ashfox:schema:start -->';
const end = '<!-- ashfox:schema:end -->';
const targets = [
  ['docs/language/README.md', 'Field | Type and constraints | Optional | Default | Meaning'],
  [
    'docs/translations/ko/language/README.md',
    '필드 | 타입과 제약 조건 | 선택 여부 | 기본값 | 설명',
  ],
];
const code = (value) => '`' + JSON.stringify(value).replaceAll('|', '\\|') + '`';

const table = (decl, header) =>
  [
    '### `' + decl.id + '`',
    '',
    decl.doc,
    '',
    '| ' + header + ' |',
    '| --- | --- | --- | --- | --- |',
    ...Object.entries(decl.fields).map(([name, field]) => {
      const fallback = field.default === undefined ? '—' : code(field.default);
      return `| \`${name}\` | ${code(field.type)} | ${field.optional} | ${fallback} | ${field.doc.replaceAll('|', '\\|')} |`;
    }),
  ].join('\n');

const updateTables = (source, language, header) => {
  const left = source.indexOf(start);
  const right = source.indexOf(end);
  if (
    left < 0 ||
    right < left ||
    left !== source.lastIndexOf(start) ||
    right !== source.lastIndexOf(end)
  )
    throw new Error('Expected one pair of schema markers');
  const tables = language.declarations.map((decl) => table(decl, header));
  return [source.slice(0, left + start.length), ...tables, source.slice(right)].join('\n\n');
};

const syncTables = (language, write) => {
  require('./materialEffects')(write);
  for (const [file, header] of targets) {
    const target = path.resolve(__dirname, '../..', file);
    const source = fs.readFileSync(target, 'utf8');
    const updated = updateTables(source, language, header);
    if (source === updated) continue;
    if (!write) throw new Error(file + ' is stale. Run node scripts/docs/language.js');
    fs.writeFileSync(target, updated);
  }
};
const verifyTables = (language) => syncTables(language, false);
if (require.main === module) {
  require('../tests/tsRegister');
  syncTables(require('@ashfox/engine-core').describeLanguage(), true);
}
module.exports = { updateTables, verifyTables };
