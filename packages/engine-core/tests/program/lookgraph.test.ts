import { cameraSpec, INDEX_PATH, INDEX_SOURCE, lookSpec } from '../support/defaults';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { resolveWorldPreviews } from '../../src/compiler/camera/observation';
import { readCompiledModelAuthority } from '../../src/compiler/directory/models';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { createLookDesignReader } from '../../src/compiler/look/design';
import { createPresetLookResolver, resolveLook } from '../../src/compiler/look/resolve';
import { compileFailure } from '../../src/compiler/directory/registry';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { compileDirectoryWorkspace, testCameraResolver } from '../support/camera';
import { expressionFields, STD_LOOK_LIBRARY } from '../support/look';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from '../support/showcasecache';
import { VALID_ASSET_SOURCE } from './asset/fixture';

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

// Look design reader caching, batch reuse and world preview preset resolver deduplication.
{
  const extraction: typeof import('../../src/project/program/syntax/designExtract') = require('../../src/project/program/syntax/designExtract');
  const source = STD_LOOK_LIBRARY.get(lookSpec)!;
  const batch = (size: number) => {
    const entries = Array.from({ length: size }, (_, i) => ({
      name: `wolf${i}`,
      path: `models/wolf${i}.ashfox`,
    }));
    const config = JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'demo',
      packages: [
        {
          name: 'demo',
          root: 'assets',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            dependencies: [],
            entries,
            modules: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    });
    const files = entries.map(({ name, path }, i) => ({
      path: `assets/${path}`,
      source: VALID_ASSET_SOURCE.replace('model wolf', `model ${name}`)
        .replaceAll('body', `body${i}`)
        .replace('#4a170f', '#4a17' + i.toString(16).padStart(2, '0')),
    }));
    const result = compileDirectoryWorkspace(config, files);
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics[0]));
    assert.equal(result.products.length, size);
    return result.products;
  };
  const extract = extraction.extractExportedDesignData;
  let passes = 0;
  const spy = mock.getter(
    extraction,
    'extractExportedDesignData',
    () =>
      (...args: Parameters<typeof extract>) => {
        const res = extract(...args);
        if (res.typedDesigns.has('SunlitVoxel')) passes++;
        return res;
      },
  );
  try {
    const products = batch(3);
    assert.equal(passes, 1);
    assert.equal(JSON.stringify(batch(3)), JSON.stringify(products));
    assert.equal(passes, 2);
    passes = 0;
    const read = createLookDesignReader();
    let current = source;
    const res = (path: string, design = 'SunlitVoxel', sunElevationDeg?: number) => {
      const pt = { offset: 5, line: 1, column: 6 };
      return resolveLook(
        {
          preset: { kind: 'design', path, alias: 'sky', design },
          span: { start: pt, end: pt },
          sunElevationDeg,
        },
        'models/test.ashfox',
        () => current,
        read,
      ).look;
    };
    const initial = res('./one.ashfox');
    assert.equal(res('./one.ashfox', 'SunlitVoxel', 42).sun.elevationDeg, 42);
    assert.deepEqual(res('./one.ashfox'), initial);
    assert.equal(res('./one.ashfox', 'GoldenHour').preset, 'sky.GoldenHour');
    assert.equal(passes, 1);
    assert.deepEqual(res('./two.ashfox'), initial);
    assert.deepEqual(res('./one.ashfox'), initial);
    assert.equal(passes, 2);
    current = source.replace('#3f78c8', '#010203');
    assert.deepEqual(res('./one.ashfox').sky.zenithRgb, [1, 2, 3]);
    assert.equal(passes, 3);
    assert.throws(
      () => res('./one.ashfox', 'Absent'),
      (e: unknown) =>
        e instanceof WorldInputError &&
        e.detail.file === 'models/test.ashfox' &&
        e.detail.span?.start.offset === 5,
    );
    assert.equal(passes, 3);
    current = 'ashfox 1 module broken {';
    assert.throws(() => res('./one.ashfox'), WorldInputError);
    current = source;
    assert.deepEqual(res('./one.ashfox'), initial);
    assert.equal(passes, 4);
  } finally {
    spy.mock.restore();
  }
  const designMod: typeof import('../../src/compiler/look/design') = require('../../src/compiler/look/design');
  const graphMod: typeof import('../../src/compiler/look/graph') = require('../../src/compiler/look/graph');
  const probeUnit = parseWorldSource(
    'ashfox 1 world probe { terrain { size = 64u; chunk_size = 64u; seed = 2; } region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; } }',
    'probe.ashfox',
  );
  const resolver = testCameraResolver();
  const presets = ['golden_hour', 'moonlit_lantern', 'golden_hour', 'moonlit_lantern'] as const;
  const previews = presets.map((look, i) => ({
    name: `view${i}`,
    look,
    camera: 'perspective' as const,
  }));
  const raw = previews.map(({ name }, i) => ({
    name,
    properties: {},
    camera: { ev_compensation: i / 4 },
  }));
  const snapshot = (moduleSource: string, override?: 'golden_hour') => {
    const readSource = (lookup: string) => (lookup === INDEX_PATH ? INDEX_SOURCE : moduleSource);
    const expected = previews.map(
      ({ look }) => resolveLook(override ?? look, 'probe.ashfox', readSource).look,
    );
    const worldLook = resolveLook(probeUnit.look, 'probe.ashfox', readSource).look;
    const readers = mock.fn(designMod.createLookDesignReader);
    const evaluations = mock.fn(graphMod.evaluateLookGraph);
    const rSpy = mock.getter(designMod, 'createLookDesignReader', () => readers);
    const gSpy = mock.getter(graphMod, 'evaluateLookGraph', () => evaluations);
    try {
      const { previews: views } = resolveWorldPreviews(
        { outputs: [], previews },
        {
          previewViews: previews.map(({ name }) => name),
          controls: override ? { look: override } : {},
        },
        {
          unit: { ...probeUnit, previews: raw },
          cameraResolver: resolver,
          look: worldLook,
          file: 'probe.ashfox',
          resolvePreset: createPresetLookResolver('probe.ashfox', readSource),
        },
      );
      assert.equal(readers.mock.callCount(), 1);
      assert.equal(evaluations.mock.callCount(), 1);
      for (const [i, view] of views.entries()) {
        assert.deepEqual(view.resolvedLook, expected[i]!);
        assert.deepEqual(
          view.resolvedCamera,
          resolver.resolve(
            'world_preview',
            expected[i]!.exposureEv,
            raw[i]!.camera,
            'probe.ashfox',
          ),
        );
      }
      assert.equal(views[0]!.resolvedLook, views[2]!.resolvedLook);
      assert.equal(views[1]!.resolvedLook, views[3]!.resolvedLook);
      if (override) assert.equal(views[0]!.resolvedLook, views[1]!.resolvedLook);
      return views[1]!.resolvedLook!;
    } finally {
      gSpy.mock.restore();
      rSpy.mock.restore();
    }
  };
  const original = snapshot(source);
  const changed = snapshot(source.replace('exposure_ev = 0.6;', 'exposure_ev = 0.9;'));
  assert.notEqual(original.exposureEv, changed.exposureEv);
  assert.equal(changed.exposureEv, 0.9);
  assert.equal(snapshot(source, 'golden_hour').preset, 'golden_hour');
}
