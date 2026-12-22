import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditArtDirection, foldExpr, formatMarkdownReport } from './audit.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'audit.mjs');
const MAT = 'packages/engine-core/src/textures/surface/materials/';
const CASES = [
  [
    'inline gain',
    { [`${MAT}a.ts`]: 'const albedo = c * 0.3;\n' },
    (r) =>
      r.findings.some(
        (f) => f.provenance === 'artistic_inline' && f.foldedValue === 0.3 && f.owner === 'D2',
      ),
    1,
  ],
  [
    'renamed alias gain',
    { [`${MAT}b.ts`]: 'const dim = 0.3;\nconst albedo = c * dim;\n' },
    (r) =>
      r.findings.some(
        (f) =>
          f.provenance === 'artistic_alias' && f.foldedValue === 0.3 && f.aliasChain[0] === 'dim',
      ),
    1,
  ],
  [
    'multiplied composed gain',
    { [`${MAT}c.ts`]: 'const a = 0.5;\nconst b = 0.6;\nconst albedo = c * a * b;\n' },
    (r) => r.findings.some((f) => f.provenance === 'artistic_composed' && f.foldedValue === 0.3),
    1,
  ],
  [
    'generated shader mismatch',
    {
      'packages/library/sdk/shader-core/aerial.core.glsl': 'float x = 0.5;\n',
      'packages/library/sdk/three/adapters/v185/shaders/worldAerial.glsl':
        '// @ashfox:generated-start aerial\n// Generated from packages/library/sdk/shader-core/aerial.core.glsl (glsl); do not edit.\nfloat x = 0.99;\n// @ashfox:generated-end aerial\n',
    },
    (r) =>
      r.findings.some((f) => f.provenance === 'generated_shader' && f.disposition === 'fix_drift'),
    1,
  ],
  [
    'WGSL dead binding',
    {
      'packages/library/sdk/bevy/look/src/a.wgsl':
        '@group(0) @binding(0) var<uniform> unusedGain: f32;\n',
    },
    (r) =>
      r.findings.some(
        (f) =>
          f.provenance === 'dead_binding' &&
          f.symbol === 'unusedGain' &&
          f.disposition === 'remove_dead',
      ),
    1,
  ],
  [
    'unconsumed wire field',
    {
      'packages/library/sdk/spec/lookWire.ts':
        "export const LOOK_WIRE_NAMES = {\n  orphanGain: 'orphanGain',\n};\n",
    },
    (r) => r.findings.some((f) => f.provenance === 'unconsumed_wire' && f.symbol === 'orphanGain'),
    1,
  ],
  [
    'omitted domain path',
    { 'packages/library/sdk/spec/orphan.glsl': 'float x = 0.5;\n' },
    (r) => r.uncoveredPaths.includes('packages/library/sdk/spec/orphan.glsl'),
    1,
  ],
  [
    'standard transfer control',
    { 'packages/engine-core/src/textures/colorSpace.ts': 'const luma = c * 0.2126;\n' },
    (r) =>
      r.findings.some(
        (f) =>
          f.provenance === 'math_standard' &&
          f.disposition === 'keep_standard' &&
          f.owner === 'none',
      ),
    0,
  ],
  [
    'non-look homonym control',
    {
      'packages/engine-core/src/compiler/world/pcg/a.ts':
        'const ramp = smoothstep(-f.radius * 0.55, f.radius * 0.55, u);\n',
    },
    (r) =>
      r.findings.some(
        (f) =>
          f.provenance === 'non_look_homonym' &&
          f.disposition === 'keep_standard' &&
          f.owner === 'none',
      ),
    0,
  ],
];

for (const [name, files, match, expectedExit] of CASES) {
  test(`detects ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-art-audit-'));
    try {
      for (const [rel, body] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
      }
      const report = auditArtDirection(dir);
      assert.ok(match(report), JSON.stringify(report));
      const cli = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--fail-on-unexplained'], {
        encoding: 'utf8',
      });
      assert.equal(cli.status, expectedExit, cli.stderr || cli.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('foldExpr respects parentheses and refuses unknown or zero denominators', () => {
  assert.equal(foldExpr('2.0 / (0.5 * 4.0)').value, 1);
  assert.equal(foldExpr('2.0 / (unknown * 4.0)').value, null);
  assert.equal(foldExpr('2.0 / (0.5 - 0.5)').value, null);
  assert.equal(foldExpr('2.0 / 0').value, null);
});

test('repo audit is deterministic, covers workstreams and fails strictly until clean', () => {
  const first = auditArtDirection();
  assert.equal(JSON.stringify(first), JSON.stringify(auditArtDirection()));
  assert.equal(first.summary.generatedMismatchCount, 0);
  assert.equal(first.unresolvedPaths.length, 0);
  assert.equal(first.uncoveredPaths.length, 0);
  assert.equal(first.summary.nonLookCount, 4);
  assert.ok(first.scannedFileCount >= 1000 && first.summary.unexplainedCount > 0);
  for (const ws of ['atmosphere', 'contact', 'contract', 'material', 'transport', 'weathering']) {
    assert.ok(first.summary.byWorkstream[ws] > 0, `missing workstream ${ws}`);
  }
  assert.match(formatMarkdownReport(first), /# Art-Direction Audit Summary/);
});
