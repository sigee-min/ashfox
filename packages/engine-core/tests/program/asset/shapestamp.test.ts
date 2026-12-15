import { summarizeSourceModularity } from '../../../src/hooks/modularityScan';
import assert from 'node:assert/strict';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import { prepareStamps } from '../../../src/compiler/program/asset/texture/stamps';
import { createTextureReporter } from '../../../src/compiler/program/asset/texture/report';
import { compileWorkspace, root, surface, rig } from './parserfixture';

const eye = `size = (4px, 3px);
 ellipse white { cx = 2px; cy = 1.5px; rx = 2px; ry = 1.5px; fill = sclera; }
 rect pupil { x = 1px; y = 1px; width = 2px; height = 2px; fill = iris; }
 dot glint { at = (1px, 1px); fill = light; }`;
const parse = (body: string) =>
  parseAssetSource(`ashfox 1
module faces { export resource eye : stamp { params { iris = color; } ${body} } }`);
for (const bad of [
  eye.replace('4px', '0px'),
  eye.replace('3px', '3.5px'),
  eye.replace('glint', 'white'),
  eye.replace('fill = iris;', ''),
  eye.replace('light', '#abcdef'),
]) {
  assert.ok(parse(bad).diagnostics.length);
}
assert.ok(
  parse('pixels = "a"; a = eye;').diagnostics.some(
    (d) => d.code === 'asset.retired-pixels' && d.hint?.includes('shapes'),
  ),
);
const compile = (args: string, body = eye) =>
  compileWorkspace(root, {
    surface: surface
      .replace('module surface {', 'module surface { import "./rig.ashfox" as r;')
      .replace('texture atlas {', `texture atlas { stamp pupil = r.eye(${args});`),
    rig: rig.replace(
      'module rig {',
      `module rig { export resource eye : stamp { params { iris = color; } ${body} }`,
    ),
  });
for (const color of ['brown', 'blue']) {
  const result = compile(color);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const decl = Object.values(result.hir.surfaces)[0]?.textureSource?.payload.statements.find(
    (s) => s.kind === 'stamp-decl',
  );
  assert.ok(decl?.kind === 'stamp-decl');
  const palette = new Map(
    ['sclera', color, 'light'].map((name) => [name, { kind: 'color' as const, color: '#ffffff' }]),
  );
  const reporter = createTextureReporter('surface', decl.span, () => {});
  const stamp = prepareStamps([decl], palette, reporter)?.get('pupil');
  assert.deepEqual(
    stamp?.cells.map((cell) => cell?.role ?? null),
    [null, 'sclera', 'sclera', null, 'sclera', 'light', color, 'sclera', null, color, color, null],
  );
  palette.delete(color);
  assert.equal(prepareStamps([decl], palette, reporter), null);
}
const badArity = compile('red, blue');
assert.ok(!badArity.ok && badArity.diagnostics.some((d) => d.code === 'asset.stamp-arity'));

const combined = compile(
  'blue',
  `size = (6px, 1px);
  rect field { x = 0px; y = 0px; width = 6px; height = 1px; fill = iris; }
  dot gaps { at = (0px, 0px); repeat { count = 3; step = (2px, 0px); } mode = subtract; fill = iris; }
  rect clip { x = 0px; y = 0px; width = 4px; height = 1px; mode = intersect; fill = iris; }`,
);
assert.ok(combined.ok);
const clipped = Object.values(combined.hir.surfaces)[0]?.textureSource?.payload.statements.find(
  (s) => s.kind === 'stamp-decl',
);
assert.ok(clipped?.kind === 'stamp-decl');
const palette = new Map([['blue', { kind: 'color' as const, color: '#0000ff' }]]);
const prepared = prepareStamps(
  [clipped],
  palette,
  createTextureReporter('surface', clipped.span, () => {}),
);
assert.deepEqual(
  prepared?.get('pupil')?.cells.map((cell) => cell?.role ?? null),
  [null, 'blue', null, 'blue', null, null],
);

const blocks = (source: string) =>
  summarizeSourceModularity('ashfox 1\nmodule m { ' + source + ' }').blocks;
assert.equal(blocks(`export resource eye : stamp { params { iris = color; } ${eye} }`).length, 1);
assert.deepEqual(blocks('stamp eye { at = (1px, 1px); }'), []);
assert.deepEqual(blocks('stamp eye = face.eye(brown);'), []);
