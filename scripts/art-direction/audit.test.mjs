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
    'GLSL plain dead binding',
    {
      'packages/library/sdk/three/adapters/v185/shaders/effect.vert.glsl':
        'uniform sampler2D uKeys;\n',
    },
    (r) => r.summary.deadBindingCount === 1 && r.findings.some((f) => f.symbol === 'uKeys'),
    1,
  ],
  [
    'GLSL highp dead binding',
    {
      'packages/library/sdk/three/adapters/v185/shaders/effect.vert.glsl':
        '/* c */\nuniform highp sampler2D uKeys;\n',
    },
    (r) =>
      r.summary.deadBindingCount === 1 &&
      r.findings.some((f) => f.symbol === 'uKeys' && f.line === 2),
    1,
  ],
  [
    'WGSL dead binding',
    {
      'packages/library/sdk/bevy/look/src/a.wgsl':
        '@if(SKY)\n@group(0) @binding(0) var<uniform> unusedGain: f32;\n',
    },
    (r) =>
      r.uncoveredPaths.length === 0 &&
      r.summary.deadBindingCount === 1 &&
      r.findings.some((f) => f.symbol === 'unusedGain' && f.disposition === 'remove_dead'),
    1,
  ],
  [
    'WGSL reordered dead binding',
    {
      'packages/library/sdk/bevy/look/src/a.wgsl':
        '/* c\n*/\n@binding( 0 )\n/* x */ @group( 0 ) var<uniform> unusedGain : f32;\n',
    },
    (r) =>
      r.summary.deadBindingCount === 1 &&
      r.findings.some(
        (f) => f.symbol === 'unusedGain' && f.line === 4 && f.disposition === 'remove_dead',
      ),
    1,
  ],
  [
    'live shader read',
    {
      'packages/library/sdk/three/adapters/v185/shaders/a.glsl':
        'uniform highp sampler2D uKeys;\nvoid main(){texelFetch(uKeys,ivec2(0),0);}\n',
    },
    (r) => r.summary.deadBindingCount === 0,
    0,
  ],
  [
    'separate same-name shaders',
    {
      'packages/library/sdk/bevy/look/src/a.wgsl':
        '@group(0) @binding(0) var<uniform> uGain: f32;\n',
      'packages/library/sdk/bevy/look/src/b.wgsl':
        '@group(0) @binding(0) var<uniform> uGain: f32;\nfn f()->f32{return uGain;}\n',
    },
    (r) =>
      r.summary.deadBindingCount === 1 &&
      r.findings.some((f) => f.path.endsWith('/a.wgsl') && f.disposition === 'remove_dead'),
    1,
  ],
  [
    'linked shader consumer',
    {
      'packages/library/sdk/three/adapters/v185/shaders/a.glsl': 'uniform float uShared;\n',
      'packages/library/sdk/three/adapters/v185/shaders/b.glsl':
        '#include "a.glsl"\nvoid main(){gl_FragColor=vec4(uShared);}\n',
    },
    (r) => r.summary.deadBindingCount === 0,
    0,
  ],
  [
    'commented declarations',
    {
      'packages/library/sdk/three/adapters/v185/shaders/a.glsl':
        '// uniform highp sampler2D uOld;\n',
      'packages/library/sdk/bevy/look/src/a.wgsl':
        '/* /* nested */ @binding(0) @group(0) var<uniform> uOld: f32; */\n',
    },
    (r) => r.summary.deadBindingCount === 0,
    0,
  ],
  [
    'ambiguous shader reachability',
    {
      'packages/library/sdk/three/adapters/v185/shaders/a.glsl':
        '// @ashfox:foliage\nuniform sampler2D uMap;\n',
    },
    (r) =>
      r.summary.deadBindingCount === 1 &&
      r.findings.some((f) => f.symbol === 'uMap' && f.disposition === 'verify_reachability'),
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
  [
    'all six workstreams fixture',
    {
      'packages/library/sdk/bevy/look/src/lib.rs': 'let fog_density = 0.25;\n',
      'packages/engine-core/src/export/targets/gltf/world/worldSubVoxel.ts':
        'const exposure = 0.35;\n',
      'packages/library/sdk/spec/artDirection.ts': 'const roughness = 0.3;\n',
      [`${MAT}a.ts`]: 'const albedo = c * 0.3;\n',
      'packages/render-core/src/diorama.ts': 'const exposure = 0.88;\n',
      'packages/engine-core/src/export/targets/gltf/world/pcg/weathering.ts':
        'const exposure = 0.9;\n',
    },
    (r) =>
      r.summary.totalFindings === 6 &&
      r.summary.unexplainedCount === 6 &&
      JSON.stringify(r.summary.byWorkstream) ===
        '{"atmosphere":1,"contact":1,"contract":1,"material":1,"transport":1,"weathering":1}' &&
      JSON.stringify(r.summary.byOwner) === '{"B2":1,"D2":1,"E":1,"F":1,"G":1,"H":1}',
    1,
  ],
  [
    'clean fixture',
    { [`${MAT}clean.ts`]: 'const albedo = c * 1.0;\n' },
    (r) => r.summary.totalFindings === 0 && JSON.stringify(r.summary.byWorkstream) === '{}',
    0,
  ],
  [
    'Rust typed identity and overflow evidence',
    {
      'packages/library/sdk/bevy/look/src/lib.rs':
        'let fog_density = (3.9 as u32) / (2.0 as u32);\n' +
        'let fog_density = (1.5 as f32) - (((16777216.0 as f32) + (1.0 as f32)) - (16777216.0 as f32));\n' +
        'let fog_density = (1e20 as u32) * 0.5;\n',
    },
    (r) =>
      r.findings.length === 2 &&
      r.findings[0].foldedValue === 1.5 &&
      r.findings[1].foldedValue === null &&
      /unresolved cast_overflow/.test(r.findings[1].evidence),
    1,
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

test('foldExpr respects parentheses, Rust typed arithmetic and refuses unknown or zero denominators', () => {
  assert.equal(foldExpr('2.0 / (0.5 * 4.0)').value, 1);
  assert.equal(foldExpr('2.0 / (unknown * 4.0)').value, null);
  assert.equal(foldExpr('2.0 / (0.5 - 0.5)').value, null);
  assert.equal(foldExpr('2.0 / 0').value, null);
  assert.equal(foldExpr('(1.9 as u32) * 2').value, 2);
  assert.equal(foldExpr('(-1.9 as i32)').value, -1);
  assert.equal(foldExpr('(-1 as u32)').reason, 'cast_overflow');
  assert.equal(foldExpr('1.9 as u8').reason, 'unsupported_cast');
  assert.equal(foldExpr('1e20 as u32').reason, 'cast_overflow');
  assert.equal(foldExpr('f64::from((1.0 + 2.0) * 0.5)').value, 1.5);
  assert.equal(foldExpr('(-7.9 as i32) / (2.0 as i32)').value, -3);
  assert.equal(foldExpr('(-1.9 as i32) / (2.0 as i32)').value, 0);
  const env = new Map([
    ['a', { expr: '3.9 as u32' }],
    ['b', { expr: '2.0 as u32' }],
    ['big', { expr: '16777216.0 as f32' }],
    ['one', { expr: '1.0 as f32' }],
  ]);
  assert.deepEqual(foldExpr('a / b', env), { value: 1, type: 'u32', refs: ['a', 'b'], hops: 1 });
  assert.equal(foldExpr('(big + one) - big', env).value, 0);
  assert.equal(foldExpr('(1.0 as f32) + (1.0 as f64)').reason, 'type_mismatch');
  assert.equal(foldExpr('(2147483647 as i32) + (1 as i32)').reason, 'integer_overflow');
  const exprs = [
    '(3.9 as u32) / (2.0 as u32)',
    '((16777216.0 as f32) + (1.0 as f32)) - (16777216.0 as f32)',
  ];
  const rustBin =
    spawnSync('rustc', ['--version']).status === 0
      ? ['rustc']
      : ['mise', 'x', 'rust', '--', 'rustc'];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-rustc-'));
  try {
    const [src, out] = [path.join(dir, 'c.rs'), path.join(dir, 'c')];
    fs.writeFileSync(src, `fn main(){println!("{} {}",${exprs[0]},${exprs[1]});}\n`);
    assert.equal(spawnSync(rustBin[0], [...rustBin.slice(1), src, '-o', out]).status, 0);
    const rustOut = spawnSync(out, [], { encoding: 'utf8' }).stdout.trim().split(' ').map(Number);
    assert.deepEqual(
      exprs.map((e) => foldExpr(e).value),
      rustOut,
    );
    assert.deepEqual(rustOut, [1, 0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repo audit is deterministic and keeps workstream buckets consistent', () => {
  const first = auditArtDirection();
  assert.equal(JSON.stringify(first), JSON.stringify(auditArtDirection()));
  assert.equal(first.summary.generatedMismatchCount, 0);
  assert.equal(first.unresolvedPaths.length, 0);
  assert.equal(first.uncoveredPaths.length, 0);
  assert.equal(first.summary.nonLookCount, 0);
  assert.ok(first.scannedFileCount >= 1000);
  const byWs = {};
  for (const f of first.findings) byWs[f.workstream] = (byWs[f.workstream] ?? 0) + 1;
  assert.deepEqual(first.summary.byWorkstream, byWs);
  assert.equal(
    first.summary.unexplainedCount,
    first.findings.filter((f) => f.disposition !== 'keep_standard').length,
  );
  assert.match(formatMarkdownReport(first), /# Art-Direction Audit Summary/);
});
