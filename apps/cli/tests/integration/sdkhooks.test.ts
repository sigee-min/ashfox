import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
const LANTERN_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'showcase/assets/models/wall_lantern.ashfox'),
  'utf8',
);
const FIRE_LOOP_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'showcase/assets/sounds/fire_loop.ashfox'),
  'utf8',
);

interface CliFailureJson {
  readonly ok: false;
  readonly diagnostics: readonly {
    readonly code: string;
    readonly file?: string;
    readonly message: string;
  }[];
}

const runCli = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  });

const writeFiles = (rootDir: string, files: Record<string, string>): void => {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
};

const modelEntrySource = (
  name: string,
  importPath: string,
  schemaName: string,
  fieldAssign: string,
): string =>
  LANTERN_SOURCE.replace(
    'model wall_lantern {',
    `model ${name} {\n  import "${importPath}" as rules;`,
  ).replace(
    '\n}',
    `\n  meta rule_meta : rules.${schemaName} { target = ${name}; ${fieldAssign} }\n}`,
  );

const soundEntrySource = (
  name: string,
  importPath: string,
  schemaName: string,
  fieldAssign: string,
): string =>
  FIRE_LOOP_SOURCE.replace(
    'sound fire_loop {',
    `sound ${name} {\n  import "${importPath}" as rules;`,
  ).replace(
    '\n}',
    `\n  meta rule_meta : rules.${schemaName} { target = ${name}; ${fieldAssign} }\n}`,
  );

const makeWorkspaceConfig = (reverseOrder: boolean): string => {
  const modules = [
    { subpath: './alpha/rules', path: 'alpha/rules.ashfox' },
    { subpath: './beta/rules', path: 'beta/rules.ashfox' },
  ];
  const packages = [
    {
      name: 'shared_modules',
      root: 'assets/module',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: reverseOrder ? [...modules].reverse() : modules,
        dependencies: [],
      },
    },
    {
      name: 'models',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'lantern_a', path: 'lantern_a.ashfox' }],
        modules: [],
        dependencies: [{ name: 'shared_modules' }],
      },
    },
    {
      name: 'sounds',
      root: 'assets/sounds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'fire_b', path: 'fire_b.ashfox' }],
        modules: [],
        dependencies: [],
      },
    },
  ];
  const exportsList = [
    {
      name: 'lantern_a',
      entry: { packageName: 'models', entryName: 'lantern_a' },
      format: 'glb',
      directory: 'dist/models',
    },
    {
      name: 'fire_b',
      entry: { packageName: 'sounds', entryName: 'fire_b' },
      format: 'wav',
      directory: 'dist/sounds',
    },
  ];
  if (reverseOrder) {
    packages.reverse();
    exportsList.reverse();
  }
  return JSON.stringify(
    {
      format: 'ashfox-workspace',
      version: 2,
      name: 'sdk_hooks_conflict_test',
      packages,
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: exportsList,
    },
    null,
    2,
  );
};

const assertConflictRejected = (
  temp: string,
  caseName: string,
  reverseOrder: boolean,
  alphaField: string,
  alphaAssign: string,
  betaField: string,
  betaAssign: string,
  sdkTargets: string,
): void => {
  const wsDir = path.join(temp, caseName);
  writeFiles(wsDir, {
    '.ashfoxworkspace': makeWorkspaceConfig(reverseOrder),
    'assets/module/alpha/rules.ashfox': `ashfox 1\nmodule shared {\n  export schema Rule : meta {\n    ${alphaField}\n  }\n}\n`,
    'assets/module/beta/rules.ashfox': `ashfox 1\nmodule shared {\n  export schema Rule : meta {\n    ${betaField}\n  }\n}\n`,
    'assets/models/lantern_a.ashfox': modelEntrySource(
      'lantern_a',
      'shared_modules/alpha/rules',
      'Rule',
      alphaAssign,
    ),
    'assets/sounds/fire_b.ashfox': soundEntrySource(
      'fire_b',
      '../module/beta/rules.ashfox',
      'Rule',
      betaAssign,
    ),
  });
  const res = runCli('build', path.join(wsDir, '.ashfoxworkspace'), '--sdk', sdkTargets, '--json');
  assert.equal(res.status, 1, `expected failure for ${caseName}: ${res.stdout}${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as CliFailureJson;
  assert.equal(parsed.ok, false);
  assert.ok(parsed.diagnostics.length >= 2, `expected diagnostics for both sources: ${res.stdout}`);
  for (const diag of parsed.diagnostics) {
    assert.equal(diag.code, 'hooks.schema.conflict');
    assert.match(diag.message, /shared\.Rule/);
    assert.match(diag.message, /assets\/module\/alpha\/rules\.ashfox/);
    assert.match(diag.message, /assets\/module\/beta\/rules\.ashfox/);
  }
  const files = parsed.diagnostics.map((d) => d.file);
  assert.deepEqual(files, ['assets/module/alpha/rules.ashfox', 'assets/module/beta/rules.ashfox']);
  assert.equal(fs.existsSync(path.join(wsDir, 'dist/build/sdk')), false);
};

const assertValidSdkContracts = (temp: string): void => {
  const wsDir = path.join(temp, 'valid_multi_schema');
  writeFiles(wsDir, {
    '.ashfoxworkspace': makeWorkspaceConfig(false),
    'assets/module/alpha/rules.ashfox':
      'ashfox 1\nmodule alpha {\n  export schema LootRule : meta {\n    field tier : string;\n  }\n}\n',
    'assets/module/beta/rules.ashfox':
      'ashfox 1\nmodule beta {\n  export schema CombatRule : meta {\n    field damage : int;\n  }\n}\n',
    'assets/models/lantern_a.ashfox': modelEntrySource(
      'lantern_a',
      'shared_modules/alpha/rules',
      'LootRule',
      'tier = "epic";',
    ),
    'assets/sounds/fire_b.ashfox': soundEntrySource(
      'fire_b',
      '../module/beta/rules.ashfox',
      'CombatRule',
      'damage = 40;',
    ),
  });
  const res = runCli(
    'build',
    path.join(wsDir, '.ashfoxworkspace'),
    '--sdk',
    'three,unity,godot',
    '--json',
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const sdkDir = path.join(wsDir, 'dist/build/sdk');
  const threeText = fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8');
  const unityText = fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8');
  const godotText = fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8');
  for (const text of [threeText, unityText, godotText]) {
    assert.match(text, /alpha\.LootRule/);
    assert.match(text, /beta\.CombatRule/);
    assert.match(text, /tier/);
    assert.match(text, /damage/);
  }
};

const assertIdenticalSchemasAccepted = (temp: string): void => {
  const wsDir = path.join(temp, 'identical_shared_schema');
  const sharedRule =
    'ashfox 1\nmodule shared {\n  export schema Rule : meta {\n    field tier : string;\n  }\n}\n';
  writeFiles(wsDir, {
    '.ashfoxworkspace': makeWorkspaceConfig(false),
    'assets/module/alpha/rules.ashfox': sharedRule,
    'assets/module/beta/rules.ashfox': sharedRule,
    'assets/models/lantern_a.ashfox': modelEntrySource(
      'lantern_a',
      'shared_modules/alpha/rules',
      'Rule',
      'tier = "epic";',
    ),
    'assets/sounds/fire_b.ashfox': soundEntrySource(
      'fire_b',
      '../module/beta/rules.ashfox',
      'Rule',
      'tier = "rare";',
    ),
  });
  const res = runCli(
    'build',
    path.join(wsDir, '.ashfoxworkspace'),
    '--sdk',
    'three,unity,godot',
    '--json',
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const sdkDir = path.join(wsDir, 'dist/build/sdk');
  for (const file of ['ashfox-three.ts', 'AshfoxRuntime.cs', 'ashfox_runtime.gd']) {
    const text = fs.readFileSync(path.join(sdkDir, file), 'utf8');
    assert.match(text, /shared\.Rule/);
    assert.match(text, /tier/);
  }
};

const main = (): void => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-hooks-'));
  try {
    // 1. Conflicting schema IDs in normal source order fail closed with both paths reported.
    assertConflictRejected(
      temp,
      'conflict_normal',
      false,
      'field tier : string;',
      'tier = "epic";',
      'field damage : int;',
      'damage = 40;',
      'three,unity,godot',
    );
    // 2. Conflicting schema IDs in reversed source order fail closed with deterministic paths.
    assertConflictRejected(
      temp,
      'conflict_reversed',
      true,
      'field damage : int;',
      'damage = 40;',
      'field tier : string;',
      'tier = "epic";',
      'godot,unity,three',
    );
    // 3. Valid distinct workspace schemas emit cleanly across TS, Unity, and Godot SDKs.
    assertValidSdkContracts(temp);
    // 4. Identical schema definitions across modules remain accepted and emit cleanly.
    assertIdenticalSchemasAccepted(temp);
    console.log('ashfox workspace hook schema SDK integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
