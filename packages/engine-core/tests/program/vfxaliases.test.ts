import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileDirectoryVfx } from '../../src/compiler/directory/vfx';
import { VfxInputError, type VfxSourceUnit } from '../../src/project/vfx/contract';

const dust = readFileSync(
  resolve(__dirname, '../../../../library/std/vfx/impact/dust.ashfox'),
  'utf8',
);
const other = dust
  .replace('module dust', 'module other')
  .replace('count = 20;', 'count = 24;')
  .replace('duration = 0.75s;', 'duration = 0.6s;')
  .replace('#fff6e0', '#fff6ee');
const wrapper = `ashfox 1
module wrapper {
  import "./other.ashfox" as shared;
  export recipe combo {
    duration = 1s; fps = 30; loop = once; palette = shared.DesertDust;
    element ring : shared.dust_ring {}
    emitter puffs : shared.dust_puffs {}
  }
}`;
const direct = 'import "./dust.ashfox" as shared;';
const duplicate = 'import "./dust.ashfox" as second;';
const nested = 'import "./wrapper.ashfox" as wrap;';
const params = 'duration = 1s; fps = 30; loop = once; palette = shared.DesertDust;';
const blocks = (alias: string) =>
  `${params} element ring : ${alias}.dust_ring {} emitter puffs : ${alias}.dust_puffs {}`;

const compile = (imports: string[], body: string) => {
  const entry = `ashfox 1\nvfx fx { ${imports.join('\n')} ${body} }`;
  const files = new Map(
    Object.entries({ entry, dust, other, wrapper }).map(([id, source]) => {
      const path = `${id}.ashfox`;
      return [path, { path, source }] as const;
    }),
  );
  const parsed = new Map<string, VfxSourceUnit>();
  const result = compileDirectoryVfx(files, 'entry.ashfox', parsed);
  assert.equal(parsed.size, result.paths.size);
  return result.recipe;
};

const expected = compile([direct], blocks('shared'));
const recipe = compile([direct], 'use shared.DustBillow();');
for (const reverse of [false, true]) {
  const order = (a: string, b: string) => (reverse ? [b, a] : [a, b]);
  const repeated = order(direct, duplicate);
  assert.deepEqual(compile(repeated, blocks('second')), expected);
  assert.deepEqual(compile(repeated, 'use second.DustBillow();'), recipe);
  const used = compile(
    repeated,
    `${params} use second.dust_ring(); use second.dust_puffs() { count = 28; }`,
  );
  assert.equal(used.emitters[0]?.count, 28);
  assert.equal(used.elements[0]?.endTime, expected.elements[0]?.endTime);
  const imports = order(direct, nested);
  assert.deepEqual(compile(imports, blocks('shared')), expected);
  assert.deepEqual(compile(imports, 'use shared.DustBillow();'), recipe);
  const combo = compile(imports, 'use wrap.combo();');
  assert.equal(combo.palette.core, '#fff6ee');
  assert.equal(combo.emitters[0]?.count, 24);
  assert.equal(combo.elements[0]?.endTime, 0.6 * 0.72);
}
for (const body of [blocks('shared'), 'use shared.DustBillow();', 'use DustBillow();']) {
  assert.throws(
    () => compile([nested], body),
    (error: unknown) => error instanceof VfxInputError && error.detail.code === 'vfx.syntax',
  );
}

assert.throws(
  () => compile([direct, 'import "./other.ashfox" as shared;'], blocks('shared')),
  (error: unknown) => error instanceof VfxInputError && error.detail.code === 'vfx.import',
);
