import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { runCheckCommand } from '../../../src/commands/check';
import { handleCliFailure } from '../../../src/diagnostics';
import { spawnSync } from 'node:child_process';
import { SETTINGS_DESCRIPTORS, type evaluateSpriteQuality } from '@ashfox/engine-core';

const cli = path.join(__dirname, '../../../dist/ashfox.cjs');
const tileSource = fs.readFileSync(
  path.resolve(__dirname, '../../../../../docs/showcase/assets/sprites/moss_brick.ashfox'),
  'utf8',
);
const worldSource = `ashfox 1
world settings_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 1; lakes = true; } }
  region basin { landform = continent; at = (0, 0); radius = 90; elevation = 18; climate = temperate; blend = 0; }
}
`;
const registeredSettings = new Set(SETTINGS_DESCRIPTORS.map((d) => d.envVar));
const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !registeredSettings.has(key)),
);

interface CliInput {
  readonly args: readonly string[];
  readonly stdin?: string;
}

const run = (
  verb: string,
  { args, stdin }: CliInput,
  settings: Readonly<Record<string, string>> = {},
  status = 0,
) => {
  const res = spawnSync(process.execPath, [cli, verb, ...args, '--json'], {
    encoding: 'utf8',
    input: stdin,
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...baseEnv, ASHFOX_NO_CACHE: '0', ...settings },
  });
  assert.equal(res.status, status, res.error?.message ?? res.stderr + res.stdout.slice(0, 2000));
  return JSON.parse(res.stdout);
};

const sourceInputs = (temp: string, name: string, source: string): readonly CliInput[] => {
  const file = path.join(temp, name);
  fs.writeFileSync(file, source);
  return [
    { args: [file] },
    { args: ['--stdin', '--name', name], stdin: source },
    { args: ['--input-json'], stdin: JSON.stringify({ name, source }) },
  ];
};

const noiseGate = (audit: ReturnType<typeof evaluateSpriteQuality>) => {
  const gate = audit.hardGates.find(({ id }) => id === 'anti_raw_noise');
  assert.ok(gate, 'tile must expose the noise gate');
  return gate;
};

// Workspace checks and flag failures need the command's full JSON and exit status,
// but no additional CLI process. Stdin and successful source checks use the built CLI.
const check = async (input: CliInput, settings: Readonly<Record<string, string>>, status = 0) => {
  const args = ['check', ...input.args, '--json'];
  const stdout = mock.method(process.stdout, 'write', () => true);
  const previous = process.env;
  const exit = process.exitCode;
  try {
    process.env = { ...baseEnv, ASHFOX_NO_CACHE: '0', ...settings };
    process.exitCode = 0;
    await runCheckCommand(args, cli, new AbortController().signal).catch((error) =>
      handleCliFailure('check', args, error),
    );
    assert.equal(process.exitCode, status);
    assert.equal(stdout.mock.callCount(), 1);
    return JSON.parse(String(stdout.mock.calls[0]!.arguments[0]));
  } finally {
    process.env = previous;
    process.exitCode = exit;
    stdout.mock.restore();
  }
};
const assertInvalidSettings = async (input: CliInput) => {
  for (const [settings, pattern] of [
    [{ ASHFOX_BLOCKS_TILE_PX: '24' }, /env.*\/blocks\/tilePx/],
    [{ ASHFOX_WATER_BOGUS: '1' }, /ASHFOX_WATER_BOGUS/],
  ] as const) {
    const result = await check(input, settings, 2);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'cli.settings');
    assert.match(result.diagnostics[0].message, pattern);
  }
};

const verifyStandaloneAudit = async (temp: string) => {
  const inputs = sourceInputs(temp, 'moss_brick.ashfox', tileSource);
  for (const input of inputs) {
    const baseline = run('check', input).result;
    const strict = run('check', input, { ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0' }).result;
    assert.equal(baseline.kind, 'sprite');
    assert.equal(noiseGate(baseline.audit).passed, true);
    assert.equal(noiseGate(strict.audit).passed, false);
    assert.equal(strict.audit.passed, false);
    // Changing an audit setting must not change the compiled sprite bytes.
    assert.equal(strict.receipt.pngHash, baseline.receipt.pngHash);
    await assertInvalidSettings(input);
  }
};

const checkWorldSettings = (temp: string, full: boolean): void => {
  const inputs = sourceInputs(temp, 'settings_probe.ashfox', worldSource);
  const settings = { ASHFOX_BLOCKS_TILE_PX: '16' };
  const lush = run('check', inputs[0]!, { ...settings, ASHFOX_WORLD_FLORA_DENSITY: '2' }).result;
  assert.equal(lush.kind, 'world');
  for (const input of full ? inputs : [inputs[0]!]) {
    const bare = run('check', input, { ...settings, ASHFOX_WORLD_FLORA_DENSITY: '0' }).result;
    assert.equal(bare.kind, 'world');
    assert.deepEqual(bare.stats, lush.stats);
    assert.ok(
      lush.audit.metrics.maxChunkDrawCalls > bare.audit.metrics.maxChunkDrawCalls,
      'disabling ground flora must remove its draw calls from compiled chunks',
    );
    assert.ok(
      lush.audit.metrics.maxChunkGlbBytes > bare.audit.metrics.maxChunkGlbBytes,
      'disabling ground flora must reduce the compiled chunk sizes',
    );
  }
};

const writeWorkspace = (root: string): string => {
  fs.mkdirSync(path.join(root, 'assets/sprites'), { recursive: true });
  fs.writeFileSync(path.join(root, 'assets/sprites/moss_brick.ashfox'), tileSource);
  const config = path.join(root, '.ashfoxworkspace');
  fs.writeFileSync(
    config,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'check-settings',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'moss_brick', path: 'moss_brick.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'moss_brick',
          entry: { packageName: 'sprites', entryName: 'moss_brick' },
          format: 'png',
          directory: 'dist/moss_brick',
        },
      ],
      settings: { audit: { maxTileNoiseRate: 0 } },
    }),
  );
  return config;
};

const verifyWorkspaceAndDirectory = async (temp: string) => {
  const root = path.join(temp, 'workspace');
  const config = writeWorkspace(root);
  const input = { args: [config] };
  const strict = { ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0' };
  const permissive = { ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '1' };
  const baseline = await check(input, {});
  const cacheFiles = () => fs.readdirSync(path.join(root, '.ashfox-cache')).sort();
  const initial = cacheFiles();
  assert.ok(initial.length > 0);
  assert.deepEqual(await check(input, strict), baseline);
  assert.deepEqual(cacheFiles(), initial, 'equivalent settings reuse the workspace check cache');
  assert.deepEqual(await check(input, permissive), baseline);
  assert.ok(cacheFiles().length > initial.length, 'environment wins over workspace settings');
  await assertInvalidSettings(input);

  // The same settings precedence is observable at the workspace delivery gate.
  assert.equal(run('build', input, {}, 3).diagnostics[0].code, 'quality.gate');
  assert.equal(run('build', input, permissive).ok, true);

  // Directory mode verifies the published receipts, never recompiles under the current settings.
  const directory = { args: [path.join(root, 'dist/build')] };
  const verified = run('check', directory);
  assert.deepEqual(await check(directory, strict), verified);
  assert.deepEqual(await check(directory, permissive), verified);
  await assertInvalidSettings(directory);
};

export const checkSettings = async (full: boolean) => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-check-settings-'));
  try {
    checkWorldSettings(temp, full);
    if (!full) {
      await verifyStandaloneAudit(temp);
      await verifyWorkspaceAndDirectory(temp);
    }
    console.log('CLI source check settings tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
