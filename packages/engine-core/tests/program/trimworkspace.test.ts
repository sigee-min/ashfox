import assert from 'node:assert/strict';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadStdLibsCached } from '../support/stdlibs';
import { makeBuildingSource } from '../support/trimfixture';
import {
  resolveRoomTrimProfile,
  resolveStructureTrimProfile,
} from '../../src/compiler/structure/trim/roomTrim';
import { buildStructureGlbBytes } from '../../src';

const path = 'assets/structures/lodge.ashfox';
const modulePath = 'assets/module/styles.ashfox';
const config = buildStandaloneWorkspace({
  entries: [{ name: 'lodge', path }],
  filePaths: [path, modulePath],
});
const libs = loadStdLibsCached();
function design(module: string, name: string) {
  const source = libs.get('std/structure/style/' + module)!;
  const start = source.indexOf('export design ' + name + ' :');
  assert.ok(start >= 0);
  return source.slice(start, source.indexOf('\n  }', start) + 4);
}
const style = design('interiors', 'RusticInterior')
  .replace('RusticInterior', 'Harbor')
  .replace('architecture = rustic;', 'architecture = harbor; block_palette = rustic;')
  .replace('trim_profile = rustic;', 'trim_profile = pier;')
  .replace('default_interior = true;', '');
const section = design('trim', 'RusticSection')
  .replace('RusticSection', 'Pier')
  .replace('arch = rustic;', 'arch = pier;');
const source = makeBuildingSource(
  'lodge',
  'rustic',
  'gable',
  'minecraft:stone',
  'minecraft:oak_log[axis=y]',
)
  .replace('dna { arch = rustic; }', '')
  .replace(
    'density = 2;',
    'import "../module/styles.ashfox" as styles; style = styles.Harbor; density = 2;',
  );
function render(top: number) {
  const result = compileDirectoryWorkspace(
    config.configJson,
    [
      { path, source },
      {
        path: modulePath,
        source:
          'ashfox 1 module styles { ' +
          style +
          ' ' +
          section.replace('(0.7, 6.2)', '(0.7, ' + top + ')') +
          ' }',
      },
    ],
    libs,
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products.find((p) => p.kind === 'structure')!.structure;
  const { grid } = product;
  const base = resolveStructureTrimProfile(grid);
  assert.equal(base.arch, 'pier');
  assert.equal(grid.interiors![0]!.input.style_dna.arch, 'harbor');
  const local = resolveRoomTrimProfile(
    grid,
    'hall',
    resolveStructureTrimProfile(grid, { arch: 'rustic' }),
  );
  assert.equal(local.arch, 'pier');
  assert.deepEqual(local.slots.opening.section, [
    [0, 4.2],
    [0.7, top],
  ]);
  return buildStructureGlbBytes(product);
}
assert.notDeepEqual(render(5), render(7));
