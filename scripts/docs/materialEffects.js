'use strict';
const fs = require('node:fs');
const path = require('node:path');
const pascal = (id) =>
  id
    .split('_')
    .map((s) => s[0].toUpperCase() + s.slice(1))
    .join('');

module.exports = function syncMaterialEffects(write) {
  const { MATERIAL_EFFECTS } = require('../../packages/library/sdk/spec/materialEffects.ts');
  const rows = Object.entries(MATERIAL_EFFECTS);
  const doc = [];
  const declarations = [
    '// Generated from spec/materialEffects.ts by scripts/docs/language.js.',
    'material_controls! {',
  ];
  for (const [id, fields] of rows) {
    declarations.push('    ' + pascal(id) + ' {');
    for (const [key, [min, max, neutral, unit, interpolation]] of Object.entries(fields)) {
      doc.push(`| \`${id}\` | \`${key}\` | ${min}–${max} | ${neutral} | ${unit} |`);
      declarations.push(
        `        ${key}: (${min}., ${max}., ${interpolation === 'step'}, "${unit}"),`,
      );
    }
    declarations.push('    }');
  }
  const rust = [...declarations, '}', ''].join('\n');
  const sync = (file, update) => {
    const target = path.resolve(__dirname, '../..', file);
    const source = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    const text = update(source);
    if (source === text) return;
    if (!write) throw new Error(file + ' is stale. Run node scripts/docs/language.js');
    fs.writeFileSync(target, text);
  };
  sync('packages/library/sdk/bevy/look/src/effect_controls.rs', () => rust);
  for (const prefix of ['', 'translations/ko/']) {
    sync('docs/' + prefix + 'language/textures.md', (source) => {
      const start = '<!-- ashfox:effects:start -->',
        end = '<!-- ashfox:effects:end -->';
      const left = source.indexOf(start),
        right = source.indexOf(end);
      if (left < 0 || right < left) throw new Error('Missing effect table markers');
      const header = prefix
        ? '슬롯 | 값 | 범위 | 중립값 | 단위'
        : 'Slot | Control | Range | Neutral | Unit';
      return [
        source.slice(0, left + start.length),
        '',
        '| ' + header + ' |',
        '| --- | --- | --- | --- | --- |',
        ...doc,
        '',
        source.slice(right),
      ].join('\n');
    });
  }
};
