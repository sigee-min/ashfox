import { requirements } from './ciTiers.mjs';
import deadline from '../tests/deadline.js';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { poolSize } from '../tests/poolSize.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { currentShard } from './ciInventory.mjs';
const ROOT = path.resolve(import.meta.dirname, '../..');
export const runPhase = ({ slot, args, env, limit }) =>
  new Promise((resolve) => {
    const { ASHFOX_TEST_SHARD: _shard, ASHFOX_TEST_FILES: _files, ...base } = process.env;
    const started = Date.now();
    console.log(`::group::${slot}`);
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      detached: deadline.detached,
      env: { ...base, ASHFOX_CLI_PREBUILT: '1', ...env },
      stdio: 'inherit',
    });
    deadline.supervise(child, env.ASHFOX_CAPTURE_GROUP || slot, limit, (error) =>
      resolve({ slot, ok: false, detail: error.message }),
    );
    child.on('error', (error) => resolve({ slot, ok: false, detail: error.message }));
    child.on('close', (code, signal) => {
      console.log('::endgroup::');
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      resolve({
        slot,
        exitCode: code,
        ok: code === 0,
        detail: `exit ${code ?? signal} after ${seconds} s`,
      });
    });
  });

if (import.meta.main) {
  const { spec, tier, job } = currentShard();
  const dir = mkdtempSync(path.join(tmpdir(), 'ashfox-shard-'));
  const run = async (slot, args, group = '') => {
    const env = {
      ASHFOX_CLI_REQUIRED: requirements(job).cli ? '1' : '0',
      ASHFOX_FIXTURE_CACHE_DIR: dir,
      ASHFOX_TEST_TIER: tier,
      ASHFOX_CAPTURE_GROUP: group,
    };
    const result = await runPhase({
      slot,
      args,
      env,
      limit: tier === 'nightly' ? 4500000 : 1200000,
    });
    if (!result.ok) throw new Error(slot + ' ' + result.detail);
  };
  try {
    console.log('Shard', spec, tier, job.engine.length, job.cli.length, job.capture);
    // Any two adjacent engine files can both build full worlds from a cold cache.
    // Reserve the old 1.5-slot peak for every worker without a per-file timing registry.
    const workers = Math.max(1, Math.floor(poolSize() / 1.5));
    if (job.engine.length)
      await run('engine', [
        'packages/engine-core/run.js',
        '--shard',
        spec,
        '--jobs',
        String(workers),
      ]);
    if (job.cli.length) await run('cli', ['apps/cli/run.js', 'default', '--shard', spec]);
    for (const group of job.capture) await run(group, ['apps/cli/run.js', 'capture'], group);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
