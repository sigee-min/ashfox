import assert from 'node:assert/strict';
import type { NativeSourceMetadata } from '../../src/project/directory/source';
import type { DirectoryWorkspace } from '../../src/project/directory/contract';
import { createDirectoryWorkspaceCache } from '../../src/compiler/directory/cache';
import { validateCanonicalLayout } from '../../src/compiler/directory/layout';
import {
  collectEntryClosure,
  compileDirectoryWorkspace,
  entryBucketViolation,
  inspectNativeSource,
  moduleOnlyViolation,
  readDirectoryWorkspace,
  resolveWorkspaceImport,
  sharedModuleViolation,
  sourceRootViolation,
  validateWorkspaceLayout,
} from '../../src';

const spriteSource = (id: string, importSpec = ''): string => `ashfox 1
sprite ${id} {
  ${importSpec ? `import "${importSpec}" as shared;` : ''}
  ${importSpec ? '' : 'export resource c : material { ramp { mode = explicit; colors = [#333333, #777777, #cccccc]; } }'}
  profile = item;
  canvas = (128px, 128px);
  ${
    importSpec
      ? 'part p { mask = shared.m; material = shared.g; at = (24px, 24px); shade { form = round; light = top_left; contrast = 2; } grain clustered { amount = 0; seed = 7; } }'
      : 'rect p { x = 24px; y = 24px; width = 80px; height = 80px; material = c; shade { form = round; light = top_left; contrast = 2; } }'
  }
}`;

const sharedSpriteModule = `ashfox 1
module shared {
  export resource m : mask { width = 64px; height = 64px; rect r { x = 4px; y = 4px; width = 56px; height = 56px; radius = 6px; } }
  export resource g : material { ramp { mode = explicit; colors = [#333333, #777777, #cccccc]; } }
}`;

const workspace = (
  name: string,
  root: string,
  entries: readonly { readonly name: string; readonly path: string }[],
  modules: readonly { readonly subpath: string; readonly path: string }[],
  include: readonly string[] = ['assets/**/*.ashfox'],
): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name,
    packages: [
      {
        name: 'pkg',
        root,
        manifest: { format: 'ashfox-package', version: 1, entries, modules, dependencies: [] },
      },
    ],
    include,
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

// 1. layout.root: non-canonical folder outside assets/{models,...,worlds,module}/ rejected.
const outsideRoot = compileDirectoryWorkspace(
  workspace('proj', 'src', [{ name: 'a', path: 'a.ashfox' }], [], ['src/**/*.ashfox']),
  [{ path: 'src/a.ashfox', source: spriteSource('a') }],
);
assert.equal(outsideRoot.ok, false);
assert.match(outsideRoot.diagnostics[0]!.message, /layout\.root/);
// Regression (#R2-23): the message is generated from the one rule owner and names every bucket.
assert.match(
  outsideRoot.diagnostics[0]!.message,
  /assets\/\{models,sprites,sounds,structures,vfx,worlds,module\}\//,
);

// 2. layout.kind-mismatch: sprite entry under assets/models/ rejected.
const kindMismatch = compileDirectoryWorkspace(
  workspace('proj', 'assets', [{ name: 'a', path: 'models/a.ashfox' }], []),
  [{ path: 'assets/models/a.ashfox', source: spriteSource('a') }],
);
assert.equal(kindMismatch.ok, false);
assert.match(kindMismatch.diagnostics[0]!.message, /layout\.kind-mismatch/);

// 3. layout.module-only: entry file placed under assets/module/ rejected.
const entryInModule = compileDirectoryWorkspace(
  workspace('proj', 'assets', [{ name: 'a', path: 'module/a.ashfox' }], []),
  [{ path: 'assets/module/a.ashfox', source: spriteSource('a') }],
);
assert.equal(entryInModule.ok, false);
assert.match(entryInModule.diagnostics[0]!.message, /layout\.module-only/);

// 4. layout.shared-in-module: module imported by 2+ entries must live under assets/module/.
const sharedOutsideModule = compileDirectoryWorkspace(
  workspace(
    'proj',
    'assets',
    [
      { name: 'a', path: 'sprites/a.ashfox' },
      { name: 'b', path: 'sprites/b.ashfox' },
    ],
    [{ subpath: './shared', path: 'sprites/shared.ashfox' }],
  ),
  [
    { path: 'assets/sprites/a.ashfox', source: spriteSource('a', './shared.ashfox') },
    { path: 'assets/sprites/b.ashfox', source: spriteSource('b', './shared.ashfox') },
    { path: 'assets/sprites/shared.ashfox', source: sharedSpriteModule },
  ],
);
assert.equal(sharedOutsideModule.ok, false);
assert.match(sharedOutsideModule.diagnostics[0]!.message, /layout\.shared-in-module/);

// 5. Canonical placement in assets/module/ succeeds cleanly.
const sharedInModule = compileDirectoryWorkspace(
  workspace(
    'proj',
    'assets',
    [
      { name: 'a', path: 'sprites/a.ashfox' },
      { name: 'b', path: 'sprites/b.ashfox' },
    ],
    [{ subpath: './shared', path: 'module/shared.ashfox' }],
  ),
  [
    { path: 'assets/sprites/a.ashfox', source: spriteSource('a', '../module/shared.ashfox') },
    { path: 'assets/sprites/b.ashfox', source: spriteSource('b', '../module/shared.ashfox') },
    { path: 'assets/module/shared.ashfox', source: sharedSpriteModule },
  ],
);
assert.equal(
  sharedInModule.ok,
  true,
  sharedInModule.ok ? '' : JSON.stringify(sharedInModule.diagnostics),
);

// 6. Standalone workspace exemption allows root-relative single-file fixtures.
const standaloneOk = compileDirectoryWorkspace(
  workspace('standalone', '', [{ name: 'a', path: 'a.ashfox' }], [], ['**/*.ashfox']),
  [{ path: 'a.ashfox', source: spriteSource('a') }],
);
assert.equal(
  standaloneOk.ok,
  true,
  standaloneOk.ok ? '' : JSON.stringify(standaloneOk.diagnostics),
);

// 7. The shared rule owner (also used by the asset-build planner) agrees with the compiler.
assert.equal(sourceRootViolation('assets/vfx/spark.ashfox'), null);
assert.equal(sourceRootViolation('assets/worlds/frost.ashfox'), null);
assert.equal(sourceRootViolation('library/std/math/core.ashfox'), null);
assert.equal(sourceRootViolation('src/a.ashfox')?.code, 'layout.root');
assert.equal(moduleOnlyViolation('assets/module/a.ashfox', 'sprite')?.code, 'layout.module-only');
assert.equal(moduleOnlyViolation('assets/module/a.ashfox', 'module'), null);
assert.equal(entryBucketViolation('assets/worlds/w.ashfox', 'world'), null);
assert.equal(
  entryBucketViolation('assets/models/w.ashfox', 'vfx')?.message,
  'vfx entry must live under assets/vfx/',
);
assert.equal(sharedModuleViolation('assets/sprites/m.ashfox', 1), null);
assert.equal(sharedModuleViolation('assets/sprites/m.ashfox', 2)?.code, 'layout.shared-in-module');

// 8. Canonical facade: validateWorkspaceLayout, collectEntryClosure, resolveWorkspaceImport.
{
  const ws = readDirectoryWorkspace(
    workspace(
      'proj',
      'assets',
      [{ name: 'a', path: 'sprites/a.ashfox' }],
      [{ subpath: './shared', path: 'module/shared.ashfox' }],
    ),
  );
  const metaByPath = new Map([
    [
      'assets/sprites/a.ashfox',
      inspectNativeSource(spriteSource('a', '../module/shared.ashfox'), 'assets/sprites/a.ashfox'),
    ],
    [
      'assets/module/shared.ashfox',
      inspectNativeSource(sharedSpriteModule, 'assets/module/shared.ashfox'),
    ],
  ]);
  assert.equal(validateWorkspaceLayout(ws, metaByPath, ['assets/sprites/a.ashfox']), null);
  const entryPath = 'assets/sprites/a.ashfox';
  const modulePath = 'assets/module/shared.ashfox';
  assert.deepEqual(collectEntryClosure(entryPath, ws.packages, metaByPath), {
    ok: true,
    kind: 'sprite',
    paths: [modulePath, entryPath],
  });
  const missingEntry = new Map(metaByPath);
  missingEntry.delete(entryPath);
  assert.deepEqual(collectEntryClosure(entryPath, ws.packages, missingEntry), {
    ok: false,
    failure: {
      code: 'source.missing',
      file: entryPath,
      message: `Missing source: ${entryPath}`,
    },
  });
  assert.deepEqual(collectEntryClosure(modulePath, ws.packages, metaByPath), {
    ok: false,
    failure: {
      code: 'source.entry',
      file: modulePath,
      message: `Entry "${modulePath}" must declare a compiled asset`,
    },
  });
  const brokenModule = inspectNativeSource(
    sharedSpriteModule.replace(
      'module shared {',
      'module shared { import "./missing.ashfox" as missing;',
    ),
    modulePath,
  );
  assert.deepEqual(
    collectEntryClosure(entryPath, ws.packages, new Map(metaByPath).set(modulePath, brokenModule)),
    {
      ok: false,
      failure: {
        code: 'source.import',
        file: modulePath,
        specifier: './missing.ashfox',
        message: `Unresolved import "./missing.ashfox" from "${modulePath}"`,
      },
    },
  );
  assert.equal(
    resolveWorkspaceImport(ws.packages, 'assets/sprites/a.ashfox', 'pkg/shared', true),
    'assets/module/shared.ashfox',
  );
  assert.equal(
    resolveWorkspaceImport(ws.packages, 'assets/sprites/a.ashfox', 'pkg/shared', false),
    null,
  );
}

// File rules run once even on cache hits. Unreferenced modules have no graph reads.
{
  const ws = readDirectoryWorkspace(
    workspace('proj', 'assets', [{ name: 'a', path: 'sprites/a.ashfox' }], []),
  );
  const entry = 'assets/sprites/a.ashfox';
  const cache = createDirectoryWorkspaceCache();
  const reads: string[] = [];
  const files = new Map([[entry, { path: entry, source: spriteSource('a') }]]);
  const modules = ['assets/module/b.ashfox', 'assets/module/c.ashfox'];
  for (const path of modules) {
    const meta = inspectNativeSource(sharedSpriteModule, path);
    files.set(path, { path, source: sharedSpriteModule });
    cache.inspected.set(path, {
      ...meta,
      get kind() {
        reads.push(path);
        return meta.kind;
      },
    });
  }
  validateCanonicalLayout(ws, files, [entry], cache);
  assert.deepEqual(reads, modules);

  const outside = { path: 'src/bad.ashfox', source: 'invalid' };
  const misplaced = { path: 'assets/module/a.ashfox', source: spriteSource('a') };
  const check = (first: typeof outside, second: typeof outside) =>
    validateCanonicalLayout(
      ws,
      new Map([
        [first.path, first],
        [second.path, second],
      ]),
      [entry],
    );
  assert.throws(() => check(outside, misplaced), /^Error: src\/bad\.ashfox: layout\.root:/);
  assert.throws(
    () => check(misplaced, outside),
    /^Error: assets\/module\/a\.ashfox: layout\.module-only:/,
  );
}

// Multi-entry closures share package declarations and select roots per metadata snapshot.
const source = (
  kind: NativeSourceMetadata['kind'],
  imports: string[] = [],
): NativeSourceMetadata => ({ kind, imports, id: 'asset', outputs: [] });

const measuredPackages = (
  worlds: readonly string[],
  numbers: readonly number[],
  read: () => void,
): DirectoryWorkspace['packages'] => [
  {
    name: 'app',
    root: '',
    manifest: {
      format: 'ashfox-package',
      version: 1,
      dependencies: [],
      entries: [...worlds, 'main.ashfox', 'prop.ashfox'].map((path) => ({
        name: path,
        get path() {
          read();
          return path;
        },
      })),
      modules: [],
    },
  },
  {
    name: '@team/lib',
    root: 'lib',
    manifest: {
      format: 'ashfox-package',
      version: 1,
      dependencies: [],
      entries: [],
      modules: numbers.map((i) => ({
        get subpath() {
          read();
          return './m' + i;
        },
        get path() {
          read();
          return 'm' + i + '.ashfox';
        },
      })),
    },
  },
];

const declarationReads = (count: number) => {
  let reads = 0;
  const meta = new Map<string, NativeSourceMetadata>();
  const numbers = Array.from({ length: count }, (_, i) => i);
  const worlds = numbers.map((i) => 'world' + i + '.ashfox');
  const paths = numbers.map((i) => 'lib/m' + i + '.ashfox');
  for (const world of worlds) meta.set(world, source('world'));
  for (const path of paths) meta.set(path, source('module'));
  meta.set(
    'main.ashfox',
    source(
      'model',
      numbers.map((i) => '@team/lib/m' + i),
    ),
  );
  // A paint may be supplied by a variant of a separately declared model.
  const fixture = (paint: string) =>
    inspectNativeSource(
      `ashfox 1
module vehicles {
  export design Vehicle : world_fixture {
    asset = parked_sedan; paints = [${paint}]; role = parked_vehicle; half = (0.88, 1.85);
  }
}`,
      paths[0]!,
    );
  meta.set(paths[0]!, fixture('parked_sedan_blue'));
  let selections = 0;
  meta.set('prop.ashfox', {
    ...source('model'),
    get variantIds() {
      selections++;
      return ['parked_sedan_blue'];
    },
  });
  const packages = measuredPackages(worlds, numbers, () => {
    reads++;
  });
  assert.deepEqual(collectEntryClosure('main.ashfox', packages, meta), {
    ok: true,
    kind: 'model',
    paths: ['main.ashfox', ...paths].sort(),
  });
  for (const world of worlds)
    assert.deepEqual(collectEntryClosure(world, packages, meta), {
      ok: true,
      kind: 'world',
      paths: ['prop.ashfox', world],
    });
  assert.equal(selections, 1, 'select eligible props once across all worlds');
  const changed = new Map(meta).set('prop.ashfox', source('model'));
  assert.deepEqual(collectEntryClosure(worlds[0]!, packages, changed), {
    ok: true,
    kind: 'world',
    paths: [worlds[0]],
  });
  const repainted = new Map(meta).set(paths[0]!, fixture('other_paint'));
  assert.deepEqual(collectEntryClosure(worlds[0]!, packages, repainted), {
    ok: true,
    kind: 'world',
    paths: [worlds[0]],
  });
  return reads;
};
// Each entry path plus each module path and subpath is read once, even on metadata replacement.
for (const n of [64, 128]) assert.equal(declarationReads(n), 3 * n + 2);

const packages: DirectoryWorkspace['packages'] = [
  {
    name: 'lib',
    root: '',
    manifest: {
      format: 'ashfox-package',
      version: 1,
      dependencies: [],
      entries: [],
      modules: [
        { subpath: './shared', path: 'shared.ashfox' },
        { subpath: './unused', path: 'unused.ashfox' },
      ],
    },
  },
];
const graph = new Map([
  ['main.ashfox', source('model', ['./left.ashfox', './right.ashfox'])],
  ['left.ashfox', source('module', ['lib/shared'])],
  ['right.ashfox', source('module', ['./shared.ashfox'])],
  ['shared.ashfox', source('module', ['./main.ashfox'])],
  ['unused.ashfox', source('module', ['./missing.ashfox'])],
]);
assert.deepEqual(collectEntryClosure('main.ashfox', packages, graph), {
  ok: true,
  kind: 'model',
  paths: ['left.ashfox', 'main.ashfox', 'right.ashfox', 'shared.ashfox'],
});

// The last import reaches an already pending source before the broken left branch.
const broken = new Map(graph)
  .set('main.ashfox', source('model', ['lib/shared', './left.ashfox', './right.ashfox']))
  .set('left.ashfox', source('module', ['./missing.ashfox']))
  .set('shared.ashfox', source('module', ['lib/missing']));
assert.deepEqual(collectEntryClosure('main.ashfox', packages, broken), {
  ok: false,
  failure: {
    code: 'source.import',
    file: 'shared.ashfox',
    specifier: 'lib/missing',
    message: 'Unresolved import "lib/missing" from "shared.ashfox"',
  },
});

console.log('canonical boilerplate layout rules ok');

// Planner metadata and compiler inspection must count the same owners.
for (const bucket of ['models', 'module']) {
  const path = bucket + '/shared.ashfox';
  const ws = readDirectoryWorkspace(
    workspace(
      'proj',
      'assets',
      [
        { name: 'a', path: 'models/a.ashfox' },
        { name: 'b', path: 'models/b.ashfox' },
      ],
      [{ subpath: './shared', path }],
    ),
  );
  const entries = ['assets/models/a.ashfox', 'assets/models/b.ashfox'];
  const relative = '../' + path;
  for (const spec of ['pkg/shared', relative]) {
    const files = new Map(
      [
        ...entries.map((p, i) => ({
          path: p,
          source: `ashfox 1 model m${i} { import "${spec}" as lib${i}; }`,
        })),
        { path: 'assets/' + path, source: 'ashfox 1 module shared {}' },
      ].map((file) => [file.path, file]),
    );
    const metadata = new Map([...files].map(([p, f]) => [p, inspectNativeSource(f.source, p)]));
    const check = () => validateCanonicalLayout(ws, files, entries);
    const violation = validateWorkspaceLayout(ws, metadata, entries);
    if (bucket === 'models') {
      assert.equal(violation?.code, 'layout.shared-in-module');
      assert.equal(violation?.path, 'assets/' + path);
      assert.throws(check, /layout\.shared-in-module/);
    } else {
      assert.equal(violation, null);
      check();
    }
    const world = 'assets/worlds/map.ashfox';
    metadata.set(world, source('world', [relative]));
    assert.equal(validateWorkspaceLayout(ws, metadata, [entries[0]!, world]), null);
    metadata.set(entries[0]!, source('model', [relative, 'pkg/shared']));
    assert.equal(validateWorkspaceLayout(ws, metadata, [entries[0]!]), null);
  }
}
