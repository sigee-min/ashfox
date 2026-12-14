import { cameraSpec, lookSpec } from '../support/defaults';
import assert from 'node:assert/strict';
import { readCompiledModelAuthority } from '../../src/compiler/directory/models';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { createLookDesignReader } from '../../src/compiler/look/design';
import { resolveLook } from '../../src/compiler/look/resolve';
import { compileFailure } from '../../src/compiler/directory/registry';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { compileDirectoryWorkspace } from '../support/camera';
import { expressionFields, STD_LOOK_LIBRARY } from '../support/look';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from '../support/showcasecache';

const preset = expressionFields(
  STD_LOOK_LIBRARY.get(lookSpec)!
    .split('  export design SunlitVoxel : look_preset {')[1]!
    .split('\n  }')[0]!,
);
const root = (check: string) => `ashfox 1
module sky {
  import "./left.ashfox" as left;
  import "./right.ashfox" as right;
  export design Dusk {${preset.replace('exposure_ev: ratio = 0;', 'exposure_ev: ratio = left.Side.ev + right.Side.ev;')}
    check valid = ${check};
  }
}`;
const branch = (name: string, path: string) => `ashfox 1
module ${name} {
  import "${path}" as leaf;
  export design Side { ev: ratio = leaf.Light.ev; }
}`;
const graph = (value: string) =>
  new Map([
    ['sky.ashfox', root('left.Side.ev > 0%')],
    ['left.ashfox', branch('left', './leaf.ashfox')],
    ['right.ashfox', branch('right', './leaf.ashfox')],
    ['leaf.ashfox', `ashfox 1\nmodule leaf { export design Light { ev: ratio = ${value}; } }`],
  ]);
const importLine = 'import "./sky.ashfox" as sky;';
const lookBlock = 'look { preset = sky.Dusk; }';
const world = `ashfox 1
world valley {
  ${importLine}
  ${lookBlock}
  terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
}`;
const file = 'valley.ashfox';
const spec = parseWorldSource(world, file).look;
const reader = createLookDesignReader();
const resolve = (files: Map<string, string>) =>
  resolveLook(spec, file, (p) => files.get(p), reader);

for (const expr of ['1', 'false', 'Missing.value', 'right.Side.ev < 0%']) {
  const files = graph('25%');
  const source = root(expr);
  files.set('sky.ashfox', source);
  assert.throws(
    () => resolve(files),
    (error: unknown) => {
      assert.ok(error instanceof WorldInputError);
      const diagnostic = compileFailure(error).diagnostics[0]!;
      assert.equal(diagnostic.file, 'sky.ashfox');
      assert.match(diagnostic.message, /Dusk\.valid/);
      const span = error.detail.span!;
      assert.equal(source.slice(span.start.offset, span.end.offset), `check valid = ${expr};`);
      return true;
    },
  );
}
const duplicate = graph('25%');
duplicate.set('sky.ashfox', root('true').replace('as right;', 'as left;'));
assert.throws(() => resolve(duplicate), /unique import alias/);
const files = graph('25%');
files.set('right.ashfox', branch('right', './sub/../leaf.ashfox'));
const first = resolve(files);
assert.equal(first.look.exposureEv, 0.5);
assert.deepEqual(first.paths.slice().sort(), [...files.keys()].sort());
assert.equal(resolve(graph('35%')).look.exposureEv, 0.7);
files.delete('leaf.ashfox');
assert.throws(
  () => resolve(files),
  (error: unknown) => {
    assert.ok(error instanceof WorldInputError);
    assert.equal(error.detail.file, 'left.ashfox');
    assert.equal(error.detail.actual, './leaf.ashfox');
    return true;
  },
);
files.set('leaf.ashfox', branch('leaf', './sky.ashfox'));
assert.throws(() => resolve(files), /cycle/);
files.set(
  'leaf.ashfox',
  'ashfox 1\nmodule leaf { export design Light { ev: ratio = 25%; check positive = 0; } }',
);
assert.throws(() => resolve(files), /Light\.positive/);

const prepare = (value: string) => {
  const sources = graph(value);
  sources.set(file, world);
  sources.set('other.ashfox', 'ashfox 1\nmodule other {}');
  for (const [name, source] of STD_LOOK_LIBRARY)
    sources.set(virtualLibraryLogicalPath(name), source);
  const input = new Map(Array.from(sources, ([path, source]) => [path, { path, source }]));
  const result = prepareDirectoryWorld(input, file, []);
  assert.ok(!result.paths.has('other.ashfox'));
  for (const path of graph(value).keys()) assert.ok(result.paths.has(path));
  return result.world.look;
};

const fixture = loadSlicedShowcaseWorkspace({
  models: ['tideline_heron'],
  structures: ['kiln_hall'],
});
const lens = STD_LOOK_LIBRARY.get(cameraSpec)!
  .match(/export design \w+ : camera_preset \{[^}]+\}/u)![0]
  .replace('NaturalEye', 'CustomLens')
  .replace('fov = 46', 'fov = 58');
const compile = (value: string, modelValue = value) => {
  const config = JSON.parse(fixture.cfg);
  const sources = fixture.files.map((f) => {
    const match = f.source.match(/(?:model tideline_heron|structure kiln_hall)\s*\{/u);
    return match
      ? {
          ...f,
          source: f.source
            .replace(
              match[0],
              match[0] + '\n  ' + importLine + '\n  import "./lens.ashfox" as optics;',
            )
            .replace(
              /\}\s*$/u,
              lookBlock + '\npreview focus { camera { preset = optics.CustomLens; } }\n}',
            ),
        }
      : f;
  });
  for (const pkg of config.packages) {
    if (!pkg.manifest.entries.length) continue;
    const modules = graph(pkg.name === 'models' ? modelValue : value);
    modules.set('lens.ashfox', 'ashfox 1\nmodule lens { ' + lens + ' }');
    for (const [path, source] of modules) {
      pkg.manifest.modules.push({ subpath: './' + path.split('.')[0], path });
      sources.push({ path: pkg.root + '/' + path, source });
    }
  }
  const result = compileDirectoryWorkspace(JSON.stringify(config), sources, loadStdLibsCached());
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const model = result.products.find((p) => p.kind === 'model');
  const structure = result.products.find((p) => p.kind === 'structure');
  assert.ok(model?.kind === 'model' && structure?.kind === 'structure');
  for (const asset of [model, structure])
    assert.equal(
      asset.declarations.previews.find((p) => p.name === 'focus')?.resolvedCamera?.fov,
      58,
    );
  const expected = prepare(value);
  assert.deepEqual(model.look, modelValue === value ? expected : resolve(graph(modelValue)).look);
  assert.deepEqual(structure.look, expected);
  return {
    model: readCompiledModelAuthority(model)!.build.closureHash,
    structure: structure.closureHash,
  };
};
const before = compile('25%');
const modelOnly = compile('25%', '35%');
assert.equal(modelOnly.structure, before.structure);
const after = compile('35%');
assert.equal(modelOnly.model, after.model);
assert.notEqual(before.model, after.model);
assert.notEqual(before.structure, after.structure);
