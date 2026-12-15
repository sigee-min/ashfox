import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateGlbPerformance, structurePerformanceKind } from '@ashfox/engine-core';

// `check`/`inspect` must select the same structure GLB budget as delivery:
// tree-tagged -> tree (LOD1 0.6), generic structures -> structure (LOD1 0.25).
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
    entry: 'assets/structures/tree_probe.ashfox',
    fixtures: [],
    auditProfile: 'tree',
    kind: 'tree',
    maxLod1Ratio: 0.6,
  },
  {
    entry: 'assets/structures/cliff_archive.ashfox',
    fixtures: ['assets/structures/cliff_archive.ashfox', 'assets/module/quay/quay.ashfox'],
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
        fs.copyFileSync(path.join(REPO_ROOT, 'docs/showcase', rel), target);
      }
      const entry = path.join(dir, c.entry);

      if (c.kind === 'tree') {
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.writeFileSync(
          entry,
          `ashfox 1
structure tree_probe {
  traits { tags = [tree]; } seed = 318; density = 1; size = (13b, 16b, 13b);
  outputs = [java_structure, glb];
  palette { bark = "minecraft:oak_log"; leaves = "minecraft:oak_leaves"; }
  limb { from = (6b, 0b, 6b); to = (6b, 9b, 6b); radius = 1; end_radius = 0; block = bark; }
  limb { from = (6b, 4b, 6b); to = (9b, 8b, 6b); radius = 0; block = bark; }
  canopy { center = (6b, 9b, 6b); radii = (5, 4, 5); block = leaves; density = 88; }
}`,
        );
      }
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
