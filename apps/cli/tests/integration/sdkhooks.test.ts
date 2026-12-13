import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mock } from 'node:test';
import { BuildFailure, compileNodeBundle, readSnapshot } from '@ashfox/asset-build';
import { summarizeHookSchemas } from '@ashfox/engine-core';
import * as hookParser from '../../../../packages/engine-core/src/hooks/parse';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
const LANTERN_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'docs/showcase/assets/models/tideline_heron.ashfox'),
  'utf8',
);
const WIND_TUNNEL_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'docs/showcase/assets/sounds/wind_tunnel.ashfox'),
  'utf8',
);

interface CliFailureJson {
  readonly ok: false;
  readonly diagnostics: readonly {
    readonly code: string;
    readonly file?: string;
    readonly message: string;
    readonly location?: { readonly file: string; readonly line: number; readonly column: number };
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
    'model tideline_heron {',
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
  WIND_TUNNEL_SOURCE.replace(
    'sound wind_tunnel {',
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
      version: 1,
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
    assert.equal(diag.location?.file, diag.file);
    assert.equal(diag.location?.line, 3);
    assert.equal(diag.location?.column, 10);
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

const assertIdenticalSchemasAccepted = (temp: string): string => {
  const wsDir = path.join(temp, 'identical_shared_schema');
  const sharedRule = (fields: readonly string[]) =>
    `ashfox 1\nmodule shared {\n  export schema Rule : meta {\n    ${fields.join('\n    ')}\n  }\n}\n`;
  const fields = ['field tier : string;', 'field level? : int(1..8) = 3;'];
  writeFiles(wsDir, {
    '.ashfoxworkspace': makeWorkspaceConfig(false),
    'assets/module/alpha/rules.ashfox': sharedRule(fields),
    'assets/module/beta/rules.ashfox': sharedRule([...fields].reverse()),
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
    assert.match(text, /level/);
    assert.equal(text.match(/(?:interface|class) SharedRule\b/g)?.length, 1, file);
  }
  return wsDir;
};

const assertInvalidSchemaSummary = (): void => {
  const file = 'assets/module/rules.ashfox';
  for (const [field, expectedCode] of [
    ['field tier : nonexistent;', 'hooks.syntax'],
    ['field tier : int(8..1);', 'hooks.invalid-schema-range'],
  ] as const) {
    const result = summarizeHookSchemas({
      path: file,
      source: `ashfox 1\nmodule shared {\n  export schema Rule : meta {\n    ${field}\n  }\n}\n`,
    });
    assert.equal(result.ok, false);
    if (result.ok) assert.fail('invalid declarations must not produce a cacheable summary');
    assert.ok(
      result.diagnostics.some(
        (diag) => diag.code === expectedCode && diag.file === file && diag.span.start.line === 4,
      ),
    );
  }
};

const assertWarmSchemaCache = async (temp: string, wsDir: string): Promise<void> => {
  const cfg = path.join(wsDir, '.ashfoxworkspace');
  const snapshot = readSnapshot(cfg);
  const options = {
    cacheDir: path.join(temp, 'hook-summary-cache'),
    sdk: ['three', 'unity', 'godot'] as const,
  };
  const mutable = hookParser as { parseHooksSource: typeof hookParser.parseHooksSource };
  const originalParse = mutable.parseHooksSource;
  const parse = mock.fn(originalParse);
  mutable.parseHooksSource = parse;
  try {
    const cold = await compileNodeBundle(snapshot, 'sdk-hook-cache', undefined, options);
    const coldCalls = parse.mock.callCount();
    assert.ok(coldCalls > 0, 'cold build must parse hooks');
    assert.ok(cold.sdk?.length, 'cold build must emit SDKs');
    parse.mock.resetCalls();
    const reversed = { ...snapshot, files: [...snapshot.files].reverse() };
    const warm = await compileNodeBundle(reversed, 'sdk-hook-cache', undefined, options);
    assert.deepEqual(warm.sdk, cold.sdk, 'warm SDK bytes must match cold output for every target');
    assert.equal(parse.mock.callCount(), 0, 'warm build must not parse unchanged hook sources');

    const beta = 'assets/module/beta/rules.ashfox';
    const alpha = 'assets/module/alpha/rules.ashfox';
    const betaPath = path.join(wsDir, beta);
    const original = fs.readFileSync(betaPath, 'utf8');
    fs.writeFileSync(
      betaPath,
      original
        .replace('module shared {\n', 'module shared {\n\n')
        .replace('int(1..8) = 3', 'int(1..8) = 4'),
    );
    const edited = readSnapshot(cfg);
    parse.mock.resetCalls();
    await assert.rejects(
      () => compileNodeBundle(edited, 'sdk-hook-cache', undefined, options),
      (error: unknown) => {
        assert.ok(error instanceof BuildFailure);
        assert.equal(error.code, 'hooks.schema.conflict');
        assert.deepEqual(
          error.diagnostics?.map((d) => ({
            file: d.location?.file,
            line: d.location?.line,
            column: d.location?.column,
          })),
          [
            { file: alpha, line: 3, column: 10 },
            { file: beta, line: 4, column: 10 },
          ],
        );
        return true;
      },
    );
    assert.deepEqual(
      parse.mock.calls.map((call) => call.arguments[1]),
      [beta],
      'only the edited source must be parsed to detect a conflict',
    );
    fs.writeFileSync(betaPath, original);
    parse.mock.resetCalls();
    const repaired = await compileNodeBundle(snapshot, 'sdk-hook-cache', undefined, options);
    assert.deepEqual(repaired.sdk, cold.sdk);
    assert.equal(
      parse.mock.callCount(),
      0,
      'a failed edit must not replace valid cached summaries',
    );

    // Even a valid dependency edit must re-prepare the sound using cached unchanged syntax.
    fs.writeFileSync(betaPath, original.replace('module shared {\n', 'module shared {\n\n'));
    const validEdit = readSnapshot(cfg);
    parse.mock.resetCalls();
    const rebuilt = await compileNodeBundle(validEdit, 'sdk-hook-cache', undefined, options);
    assert.deepEqual(rebuilt.sdk, cold.sdk);
    const soundHooks = (bundle: typeof cold) =>
      bundle.artifacts.find((artifact) => artifact.path.endsWith('/fire_b.hooks.json'));
    assert.ok(soundHooks(cold), 'the sound hooks artifact must exist');
    assert.deepEqual(soundHooks(rebuilt), soundHooks(cold));
    assert.deepEqual(
      parse.mock.calls.map((call) => call.arguments[1]),
      [beta],
      'a valid dependency edit must share parsing between sound preparation and SDK summaries',
    );
    parse.mock.resetCalls();
    await compileNodeBundle(validEdit, 'sdk-hook-cache', undefined, options);
    assert.equal(parse.mock.callCount(), 0, 'a successful edit must update the shared cache');
  } finally {
    mutable.parseHooksSource = originalParse;
  }
};

const main = async (): Promise<void> => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-hooks-')));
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
    const identical = assertIdenticalSchemasAccepted(temp);
    assertInvalidSchemaSummary();
    await assertWarmSchemaCache(temp, identical);
    console.log('ashfox workspace hook schema SDK integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

void main();
