import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS_DESCRIPTORS, type evaluateSpriteQuality } from '@ashfox/engine-core';
import {
  commandOutput,
  pkgSpec,
  showcaseSource,
  withTempDir,
  writeWorkspace,
} from './support/observecheck';

const tileSource = showcaseSource('sprites/moss_brick.ashfox');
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

const run = async (
  verb: string,
  { args, stdin }: CliInput,
  settings: Readonly<Record<string, string>> = {},
  status = 0,
) => {
  const res = await commandOutput([verb, ...args, '--json'], {
    stdin,
    env: { ...baseEnv, ASHFOX_NO_CACHE: '0', ...settings },
  });
  assert.equal(res.status, status, res.stderr + res.stdout.slice(0, 2000));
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

const assertInvalidSettings = async (input: CliInput) => {
  for (const [settings, pattern] of [
    [{ ASHFOX_BLOCKS_TILE_PX: '24' }, /env.*\/blocks\/tilePx/],
    [{ ASHFOX_WATER_BOGUS: '1' }, /ASHFOX_WATER_BOGUS/],
  ] as const) {
    const result = await run('check', input, settings, 2);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, 'cli.settings');
    assert.match(result.diagnostics[0].message, pattern);
  }
};

const verifyStandaloneAudit = async (temp: string) => {
  for (const input of sourceInputs(temp, 'moss_brick.ashfox', tileSource)) {
    const baseline = (await run('check', input)).result;
    const strict = (await run('check', input, { ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0' })).result;
    assert.equal(baseline.kind, 'sprite');
    assert.equal(noiseGate(baseline.audit).passed, true);
    assert.equal(noiseGate(strict.audit).passed, false);
    assert.equal(strict.audit.passed, false);
    assert.equal(strict.receipt.pngHash, baseline.receipt.pngHash);
    await assertInvalidSettings(input);
  }
};

const checkWorldSettings = async (temp: string): Promise<void> => {
  const inputs = sourceInputs(temp, 'settings_probe.ashfox', worldSource);
  const settings = { ASHFOX_BLOCKS_TILE_PX: '16' };
  const lush = (await run('check', inputs[0]!, { ...settings, ASHFOX_WORLD_FLORA_DENSITY: '2' }))
    .result;
  assert.equal(lush.kind, 'world');
  for (const input of inputs) {
    const bare = (await run('check', input, { ...settings, ASHFOX_WORLD_FLORA_DENSITY: '0' }))
      .result;
    assert.equal(bare.kind, 'world');
    assert.deepEqual(bare.stats, lush.stats);
    assert.ok(lush.audit.metrics.maxChunkDrawCalls > bare.audit.metrics.maxChunkDrawCalls);
    assert.ok(lush.audit.metrics.maxChunkGlbBytes > bare.audit.metrics.maxChunkGlbBytes);
  }
};

const verifyWorkspaceAndDirectory = async (temp: string) => {
  const root = path.join(temp, 'workspace');
  const config = writeWorkspace(root, {
    name: 'check-settings',
    packages: [pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['moss_brick'] })],
    exports: [
      {
        name: 'moss_brick',
        entry: { packageName: 'sprites', entryName: 'moss_brick' },
        format: 'png',
        directory: 'dist/moss_brick',
      },
    ],
    settings: { audit: { maxTileNoiseRate: 0 } },
    files: { 'assets/sprites/moss_brick.ashfox': tileSource },
  });
  const input = { args: [config] };
  const strict = { ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '0' };
  const permissive = { ASHFOX_AUDIT_MAX_TILE_NOISE_RATE: '1' };
  const baseline = await run('check', input, {});
  const cacheFiles = () => fs.readdirSync(path.join(root, '.ashfox-cache')).sort();
  const initial = cacheFiles();
  assert.ok(initial.length > 0);
  assert.deepEqual(await run('check', input, strict), baseline);
  assert.deepEqual(cacheFiles(), initial, 'equivalent settings reuse the workspace check cache');
  assert.deepEqual(await run('check', input, permissive), baseline);
  assert.ok(cacheFiles().length > initial.length, 'environment wins over workspace settings');
  await assertInvalidSettings(input);

  assert.equal((await run('build', input, {}, 3)).diagnostics[0].code, 'quality.gate');
  assert.equal((await run('build', input, permissive)).ok, true);

  const directory = { args: [path.join(root, 'dist/build')] };
  const verified = await run('check', directory);
  assert.deepEqual(await run('check', directory, strict), verified);
  assert.deepEqual(await run('check', directory, permissive), verified);
  await assertInvalidSettings(directory);
};

withTempDir('ashfox-check-settings-', async (temp) => {
  await checkWorldSettings(temp);
  await verifyStandaloneAudit(temp);
  await verifyWorkspaceAndDirectory(temp);
  console.log('CLI source check settings tests ok');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
