import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateGlbPerformance, structurePerformanceKind } from '@ashfox/engine-core';

// `check`/`inspect` must select the same structure GLB budget as delivery:
// role=tree -> tree (LOD1 0.6), generic structures -> structure (LOD1 0.25).
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const runJson = (...args: string[]) => {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true, res.stdout);
  return json.result;
};

const CASES = [
  {
    entry: 'assets/structures/oak_sapling.ashfox',
    fixtures: ['assets/structures/oak_sapling.ashfox'],
    auditProfile: 'tree',
    kind: 'tree',
    maxLod1Ratio: 0.6,
  },
  {
    entry: 'assets/structures/hay_barn.ashfox',
    fixtures: ['assets/structures/hay_barn.ashfox', 'assets/models/wall_lantern.ashfox'],
    auditProfile: undefined,
    kind: 'structure',
    maxLod1Ratio: 0.25,
  },
] as const;

const main = (): void => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-structperf-'));
  try {
    assert.equal(structurePerformanceKind('tree'), 'tree');
    assert.equal(structurePerformanceKind(undefined), 'structure');
    for (const c of CASES) {
      const dir = path.join(temp, path.basename(c.entry, '.ashfox'));
      for (const rel of c.fixtures) {
        const target = path.join(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(REPO_ROOT, 'showcase', rel), target);
      }
      const entry = path.join(dir, c.entry);

      const inspected = runJson('check', '--json', '--no-cache', entry);
      const perf = inspected.performance;
      assert.equal(perf.kind, c.kind, c.entry);
      assert.equal(perf.kind, structurePerformanceKind(c.auditProfile), c.entry);
      assert.equal(perf.budget.kind, c.kind, c.entry);
      assert.equal(perf.budget.maxLod1Ratio, c.maxLod1Ratio, c.entry);
      assert.equal(perf.passed, true, c.entry);

      // Delivery: the built GLB, judged by the delivery-selected kind, matches inspect exactly.
      const built = runJson('build', '--json', '--no-cache', entry);
      const glbExport = built.exports.find((e: { id: string }) => e.id.endsWith('_glb'));
      assert.ok(glbExport, `${c.entry}: glb export`);
      const glbBytes = new Uint8Array(
        fs.readFileSync(path.join(glbExport.directory, `${glbExport.id}.glb`)),
      );
      assert.deepEqual(evaluateGlbPerformance(glbBytes, c.kind), perf, c.entry);
      const catalog = JSON.parse(fs.readFileSync(built.catalogPath, 'utf8'));
      const delivered = catalog.assets.find(
        (a: { kind: string; metadata?: { performance?: unknown } }) =>
          a.kind === 'structure' && a.metadata?.performance,
      );
      assert.ok(delivered, `${c.entry}: delivered structure performance metadata`);
      assert.deepEqual(delivered.metadata.performance, perf.metrics, c.entry);
    }
    console.log('ashfox structure inspect/delivery performance profile parity ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
