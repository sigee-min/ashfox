'use strict';
import { commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BuildFailure, readSnapshot } from '@ashfox/asset-build';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';
import type { WorkspacePackage } from '@ashfox/engine-core';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');

const runCli = (args: string[], cwd = root) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  });

const modelPackage = (modules: WorkspacePackage['manifest']['modules'] = []): WorkspacePackage => ({
  name: 'models',
  root: 'assets/models',
  manifest: {
    format: 'ashfox-package',
    version: 1,
    entries: [{ name: 'probe', path: 'probe.ashfox' }],
    modules,
    dependencies: [],
  },
});

const workspaceJson = (
  name: string,
  packages: readonly WorkspacePackage[],
  ignore: readonly string[] = [],
): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name,
    packages,
    include: ['assets/**/*.ashfox'],
    ignore,
    build: { directory: 'dist/build' },
    exports: [],
  });

const singleEntryWorkspaceJson = (name: string, ignore: readonly string[] = []): string =>
  workspaceJson(name, [modelPackage()], ignore);

const assertDiagnosticParity = async (
  wsPath: string,
  cwd: string,
  code: string,
  file?: string,
  built = false,
): Promise<void> => {
  const diagnostics = [];
  for (const args of [
    ['check', wsPath],
    ['library', 'std', 'catalog', '--workspace', wsPath, '--json'],
  ]) {
    const res = built ? runCli(args, cwd) : await commandOutput(args, '', process.env, cwd);
    assert.equal(res.status, 1, `Expected exit 1 for ${args.join(' ')}: ${res.stdout}`);
    const report = JSON.parse(res.stdout) as {
      ok: boolean;
      diagnostics: readonly {
        code: string;
        file?: string;
        message: string;
        location?: { file: string; line: number; column: number };
      }[];
    };
    assert.equal(report.ok, false);
    assert.equal(report.diagnostics[0]?.code, code);
    assert.equal(report.diagnostics[0]?.file, file);
    if (code === 'source.budget') {
      assert.equal(report.diagnostics[0]?.message, 'Workspace source budget exceeded');
    }
    if (code.startsWith('workspace.import.')) {
      assert.equal(report.diagnostics[0]?.location?.file, file);
    }
    diagnostics.push(report.diagnostics);
  }
  assert.deepEqual(diagnostics[1], diagnostics[0], 'catalog must preserve check diagnostics');
};

const testSharedModuleLayout = async (temp: string): Promise<void> => {
  const dir = path.join(temp, 'shared-layout');
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  const wsPath = path.join(dir, '.ashfoxworkspace');
  const models = modelPackage([{ subpath: './shared', path: 'shared.ashfox' }]);
  const entries = ['first', 'second'].map((name) => ({ name, path: `${name}.ashfox` }));
  fs.writeFileSync(
    wsPath,
    workspaceJson('shared-layout', [{ ...models, manifest: { ...models.manifest, entries } }]),
  );
  for (const entry of entries) {
    fs.writeFileSync(
      path.join(dir, models.root, entry.path),
      `ashfox 1\nmodel ${entry.name} { import "./shared.ashfox" as shared; }\n`,
    );
  }
  const file = 'assets/models/shared.ashfox';
  fs.writeFileSync(path.join(dir, file), 'ashfox 1\nmodule shared {}\n');
  const snapshot = readSnapshot(wsPath);
  const cache = { enabled: false, directory: dir, fingerprint: 'shared-layout' };
  const code = 'layout.shared-in-module';
  assert.throws(
    () => planWorkspaceExecution(snapshot, cache),
    (error: unknown) => {
      assert.ok(error instanceof BuildFailure);
      assert.deepEqual(error.diagnostics, [
        {
          severity: 'error',
          code,
          file,
          message: 'Shared module imported by 2 entries must live under assets/module/',
        },
      ]);
      return true;
    },
  );
  await assertDiagnosticParity(wsPath, temp, code, file, true);
};

const testCatalogGraphValidation = async (temp: string): Promise<void> => {
  const dir = path.join(temp, 'graph-invalid');
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/ignored'), { recursive: true });
  const wsPath = path.join(dir, '.ashfoxworkspace');
  const write = (rel: string, body: string) => fs.writeFileSync(path.join(dir, rel), body);
  // 1. Missing declared entry matches check with source.missing.
  fs.writeFileSync(wsPath, singleEntryWorkspaceJson('graph-invalid'));
  await assertDiagnosticParity(wsPath, temp, 'source.missing', 'assets/models/probe.ashfox');
  // 2. Included undeclared import matches check with source.invalid.
  write(
    'assets/models/probe.ashfox',
    'ashfox 1\nmodel probe {\n  import "./extra.ashfox" as h;\n}\n',
  );
  write(
    'assets/models/extra.ashfox',
    'ashfox 1\nmodule extra {\n  import "std/model/rig/biped" as b;\n}\n',
  );
  await assertDiagnosticParity(wsPath, temp, 'source.invalid', 'assets/models/extra.ashfox');
  // 3. Ignored undeclared import matches check with source.import.
  fs.unlinkSync(path.join(dir, 'assets/models/extra.ashfox'));
  fs.writeFileSync(wsPath, singleEntryWorkspaceJson('graph-invalid', ['assets/ignored/**']));
  write(
    'assets/models/probe.ashfox',
    'ashfox 1\nmodel probe {\n  import "../ignored/secret.ashfox" as h;\n}\n',
  );
  write(
    'assets/ignored/secret.ashfox',
    'ashfox 1\nmodule secret {\n  import "std/model/rig/biped" as b;\n}\n',
  );
  await assertDiagnosticParity(wsPath, temp, 'source.import', 'assets/models/probe.ashfox');
};

const testCatalogInvalidEdges = async (temp: string): Promise<void> => {
  const dir = path.join(temp, 'invalid-edges');
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/module'), { recursive: true });
  const wsPath = path.join(dir, '.ashfoxworkspace');
  const write = (rel: string, body: string) => fs.writeFileSync(path.join(dir, rel), body);
  const modules = [
    { subpath: './a', path: 'a.ashfox' },
    { subpath: './b', path: 'b.ashfox' },
  ];
  fs.writeFileSync(wsPath, workspaceJson('invalid-edges', [modelPackage(modules)]));
  write('assets/models/probe.ashfox', 'ashfox 1\nmodel probe { import "./a.ashfox" as a; }\n');
  write('assets/models/a.ashfox', 'ashfox 1\nmodule a { import "./b.ashfox" as b; }\n');
  write(
    'assets/models/b.ashfox',
    'ashfox 1\nmodule b { import "./a.ashfox" as a; import "std/model/rig/biped" as rig; }\n',
  );
  await assertDiagnosticParity(wsPath, temp, 'workspace.import.cycle', 'assets/models/b.ashfox');

  fs.unlinkSync(path.join(dir, 'assets/models/a.ashfox'));
  fs.unlinkSync(path.join(dir, 'assets/models/b.ashfox'));
  const shared: WorkspacePackage = {
    name: 'shared',
    root: 'assets/module',
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: [],
      modules: [{ subpath: './util', path: 'util.ashfox' }],
      dependencies: [],
    },
  };
  fs.writeFileSync(wsPath, workspaceJson('invalid-edges', [modelPackage(), shared]));
  write('assets/models/probe.ashfox', 'ashfox 1\nmodel probe { import "shared/util" as util; }\n');
  write(
    'assets/module/util.ashfox',
    'ashfox 1\nmodule util { import "std/model/rig/biped" as rig; }\n',
  );
  await assertDiagnosticParity(
    wsPath,
    temp,
    'workspace.import.undeclared_dependency',
    'assets/models/probe.ashfox',
  );
  const models = modelPackage();
  fs.writeFileSync(
    wsPath,
    workspaceJson('invalid-edges', [
      { ...models, manifest: { ...models.manifest, dependencies: [{ name: 'shared' }] } },
      shared,
    ]),
  );
  const catalog = runCli(['library', 'std', 'catalog', '--workspace', wsPath, '--json'], temp);
  assert.equal(catalog.status, 0, catalog.stderr || catalog.stdout.slice(0, 500));
  const report = JSON.parse(catalog.stdout) as {
    result: {
      modules: readonly {
        specifier: string;
        usedBy: readonly { packageName: string; entryName: string }[];
      }[];
    };
  };
  const rig = report.result.modules.find((module) => module.specifier === 'std/model/rig/biped');
  assert.deepEqual(
    rig?.usedBy.map(({ packageName, entryName }) => ({ packageName, entryName })),
    [{ packageName: 'models', entryName: 'probe' }],
  );
};

const testEffectiveSourceBudget = async (temp: string, kind: 'files' | 'bytes'): Promise<void> => {
  const dir = path.join(temp, `budget-${kind}`);
  const stdDir = path.join(dir, 'library/std/model/anatomy');
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  fs.mkdirSync(stdDir, { recursive: true });
  const wsPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(wsPath, singleEntryWorkspaceJson(`budget-${kind}`));
  // Only the model is scanned initially; the std override and its imports are injected.
  const probe = 'ashfox 1\nmodel probe { import "std/model/anatomy/human_body" as body; }\n';
  fs.writeFileSync(path.join(dir, 'assets/models/probe.ashfox'), probe + ' '.repeat(1024));
  const leafCount = kind === 'files' ? 511 : 479;
  const leaves = Array.from({ length: leafCount }, (_, i) => `m${i}`);
  const rootSource = [
    'ashfox 1\nmodule human_body {',
    ...leaves.map((name) => `import "./${name}.ashfox" as ${name};`),
    '}\n',
  ].join('\n');
  fs.writeFileSync(path.join(stdDir, 'human_body.ashfox'), rootSource);
  // Keep the std directory itself under 8 MiB, but the combined set over it.
  const leafSources = leaves.map((name) => ({ name, base: `ashfox 1\nmodule ${name} {}\n` }));
  const baseBytes = leafSources.reduce((sum, { base }) => sum + Buffer.byteLength(base), 0);
  let remaining = 8 * 1024 * 1024 - Buffer.byteLength(rootSource) - baseBytes - 512;
  for (const { name, base } of leafSources) {
    const padding = kind === 'bytes' ? Math.min(19000 - base.length, remaining) : 0;
    remaining -= padding;
    fs.writeFileSync(path.join(stdDir, `${name}.ashfox`), base + ' '.repeat(padding));
  }
  if (kind === 'bytes') assert.equal(remaining, 0);
  await assertDiagnosticParity(wsPath, temp, 'source.budget');
};

const testVariantGraphBudget = (temp: string): void => {
  const dir = path.join(temp, 'variant-budget');
  const modelDir = path.join(dir, 'assets/models');
  const stdDir = path.join(dir, 'library/std/model/anatomy');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.mkdirSync(stdDir, { recursive: true });
  const wsPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(wsPath, singleEntryWorkspaceJson('variant-budget'));
  // The sealed graph permits at most 256 entries, but check seals each variant separately.
  const variants = Array.from({ length: 257 }, (_, i) => `v${String(i).padStart(3, '0')}`);
  fs.writeFileSync(
    path.join(modelDir, 'probe.ashfox'),
    `ashfox 1
model probe {
  import "std/model/anatomy/human_body" as body;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = body.S;
  surface contract SC { chart box_skin box { coverage = opaque; } material = opaque; }
  surface skin: SC {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #282c34; tone = (#3c4252, #6f7991, #abb6cf); }
      chart box_skin box { fill = tone; }
    }
  }
  component Body {
    requires rig r: body.R; requires surface s: SC;
    bind bone root to r.root;
    geometry { bone root { cube box_body { origin = (0u, 0u, 0u); size = (4u, h, 4u); surface = s.box_skin; } } }
  }
  use Body as main { r = body.R; s = skin; }
  ${variants.map((v, i) => `variant ${v} { h = ${i % 2 === 0 ? 4 : 8}u; }`).join('\n  ')}
}`,
  );
  fs.writeFileSync(
    path.join(stdDir, 'human_body.ashfox'),
    `ashfox 1
module human_body {
  export rig contract R { joint root { parent = none; role = root; channels = rotation; } }
  export skeleton S implements R { bind root { parent_origin = (0u, 0u, 0u); } }
}`,
  );

  const check = runCli(['check', wsPath, '--json', '--no-cache'], temp);
  assert.equal(check.status, 0, check.stderr || check.stdout.slice(0, 500));
  const checked = JSON.parse(check.stdout) as {
    result: { products: readonly { entry: { entryName: string } }[] };
  };
  assert.deepEqual(
    checked.result.products.map((product) => product.entry.entryName),
    variants.map((v) => `probe_${v}`),
  );
  const catalog = runCli(['library', 'std', 'catalog', '--workspace', wsPath, '--json'], temp);
  assert.equal(catalog.status, 0, catalog.stderr || catalog.stdout.slice(0, 500));
  const report = JSON.parse(catalog.stdout) as {
    result: {
      modules: readonly {
        specifier: string;
        usedBy: readonly {
          workspace: string;
          packageName: string;
          entryName: string;
          sourcePath: string;
        }[];
      }[];
    };
  };
  const body = report.result.modules.find(
    (module) => module.specifier === 'std/model/anatomy/human_body',
  );
  assert.deepEqual(body?.usedBy, [
    {
      workspace: 'variant-budget/.ashfoxworkspace',
      packageName: 'models',
      entryName: 'probe',
      sourcePath: 'variant-budget/assets/models/probe.ashfox',
    },
  ]);
};

const queryUsedBy = async (workspaces: readonly string[], cwd: string) => {
  const args = [
    'library',
    'std',
    'catalog',
    ...workspaces.flatMap((ws) => ['--workspace', ws]),
    '--json',
  ];
  const catalog = await commandOutput(args, '', process.env, cwd);
  assert.equal(catalog.status, 0, catalog.stdout.slice(0, 500));
  const report = JSON.parse(catalog.stdout) as {
    result: {
      modules: readonly {
        specifier: string;
        usedBy: readonly {
          workspace: string;
          packageName: string;
          entryName: string;
          sourcePath: string;
        }[];
      }[];
    };
  };
  return report.result.modules.find((module) => module.specifier === 'std/model/rig/biped')?.usedBy;
};

const testMultiWorkspaceIdentity = async (temp: string): Promise<void> => {
  const parentDir = path.join(temp, 'shared-entry');
  const childDir = path.join(parentDir, 'assets/models/nested');
  const modelDir = path.join(childDir, 'assets/models');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(
    path.join(modelDir, 'probe.ashfox'),
    'ashfox 1\nmodel probe { import "std/model/rig/biped" as rig; }\n',
  );
  const parentWs = path.join(parentDir, '.ashfoxworkspace');
  const childWs = path.join(childDir, '.ashfoxworkspace');
  const parentPkg = { ...modelPackage(), root: 'assets/models/nested/assets/models' };
  fs.writeFileSync(parentWs, workspaceJson('parent-ws', [parentPkg]));
  fs.writeFileSync(childWs, singleEntryWorkspaceJson('child-ws'));

  const sourcePath = 'shared-entry/assets/models/nested/assets/models/probe.ashfox';
  const expected = [
    {
      workspace: 'shared-entry/.ashfoxworkspace',
      packageName: 'models',
      entryName: 'probe',
      sourcePath,
    },
    {
      workspace: 'shared-entry/assets/models/nested/.ashfoxworkspace',
      packageName: 'models',
      entryName: 'probe',
      sourcePath,
    },
  ];
  assert.deepEqual(await queryUsedBy([parentWs, childWs], temp), expected);
  assert.deepEqual(await queryUsedBy([childWs, parentWs], temp), expected);

  const args = ['library', 'std', 'catalog'];
  const query = [...args, '--workspace', childWs, '--workspace', parentWs, '--workspace', childWs];
  const text = runCli(query, temp);
  assert.equal(text.status, 0, text.stderr);
  const group = [
    'std/model/rig/biped',
    ...expected.map(
      (ref) => `  ${ref.packageName}/${ref.entryName}  ${sourcePath}  (${ref.workspace})`,
    ),
  ];
  assert.ok(text.stdout.includes(group.join('\n') + '\n'));
  assert.doesNotMatch(runCli(args, temp).stdout, /Workspace imports/);
  const aliasDir = path.join(temp, 'shared-entry-alias');
  fs.symlinkSync(parentDir, aliasDir, 'dir');
  const repeated = await queryUsedBy(
    [
      childWs,
      path.join(aliasDir, '.ashfoxworkspace'),
      './shared-entry/../shared-entry/.ashfoxworkspace',
      parentWs,
      childWs,
    ],
    temp,
  );
  assert.deepEqual(repeated, expected);
  const sprites = { ...modelPackage(), name: 'sprites', root: 'assets/sprites' };
  const spriteDir = path.join(childDir, sprites.root);
  fs.renameSync(modelDir, spriteDir);
  fs.writeFileSync(
    path.join(spriteDir, 'probe.ashfox'),
    'ashfox 1\nsprite probe { profile = tile; canvas = (64px, 64px); }\n',
  );
  fs.writeFileSync(childWs, workspaceJson('child-ws', [sprites]));
  const unused = runCli([...args, '--workspace', childWs], temp);
  assert.equal(unused.status, 0, unused.stderr);
  assert.match(unused.stdout, /No standard-library modules are used/);
};

const testPosixBackslashWorkspaceIdentity = async (temp: string): Promise<void> => {
  if (process.platform === 'win32') return;
  const nestedDir = path.join(temp, 'ws-sep', 'nested');
  const literalBackslashDir = path.join(temp, 'ws-sep\\nested');
  const probeSource = 'ashfox 1\nmodel probe { import "std/model/rig/biped" as rig; }\n';
  for (const [dir, name] of [
    [nestedDir, 'nested-ws'],
    [literalBackslashDir, 'backslash-ws'],
  ] as const) {
    fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'assets/models/probe.ashfox'), probeSource);
    fs.writeFileSync(path.join(dir, '.ashfoxworkspace'), singleEntryWorkspaceJson(name));
  }
  const nestedWs = path.join(nestedDir, '.ashfoxworkspace');
  const literalBackslashWs = path.join(literalBackslashDir, '.ashfoxworkspace');
  const expected = [
    {
      workspace: 'ws-sep/nested/.ashfoxworkspace',
      packageName: 'models',
      entryName: 'probe',
      sourcePath: 'ws-sep/nested/assets/models/probe.ashfox',
    },
    {
      workspace: 'ws-sep\\nested/.ashfoxworkspace',
      packageName: 'models',
      entryName: 'probe',
      sourcePath: 'ws-sep\\nested/assets/models/probe.ashfox',
    },
  ];
  assert.deepEqual(await queryUsedBy([nestedWs, literalBackslashWs], temp), expected);
  assert.deepEqual(await queryUsedBy([literalBackslashWs, nestedWs], temp), expected);
};

const main = async (): Promise<void> => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-libcatalog-')));
  try {
    await testSharedModuleLayout(temp);
    await testCatalogGraphValidation(temp);
    await testCatalogInvalidEdges(temp);
    await testEffectiveSourceBudget(temp, 'files');
    await testEffectiveSourceBudget(temp, 'bytes');
    testVariantGraphBudget(temp);
    await testMultiWorkspaceIdentity(temp);
    await testPosixBackslashWorkspaceIdentity(temp);
    process.stdout.write('libcatalog: catalog and check diagnostics match\n');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

void main();
