import assert from 'node:assert/strict';
import { utf8ContractByteLength } from '@ashfox/internal-contracts';
import { assertSourceBudget } from '../../src/compiler/directory/workspace';
import { countNonEmptySourceLines } from '../../src/compiler/directory/workspace';
import { IDENTITY_TRANSFORM, type BoneNode } from '../../src/model/scene';
import { createProjectDocument } from '../../src/project/create';
import type { DirectoryFile } from '../../src/project/directory/contract';
import {
  lowerOutputsStmt,
  validateAssetDeclarations,
} from '../../src/project/directory/declarations';
import { PROJECT_SOURCE_MAX_CODE_UNITS } from '../../src/project/limits';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import type { SourceSpan } from '../../src/project/source/contract';
import { SourceFailureError } from '../../src/project/source/failure';
import { collectInspectRefs } from '../../src/project/source/inspect';
import { compileDirectoryWorkspace } from '../support/camera';
import { makeDirectoryConfig } from './harness';

// 1. Output attribute duplicate rejection & AST/asset-parser parity.
{
  const file = 'marker.ashfox';
  const modelWithOutputs = (entries: string) =>
    `ashfox 1\nmodel marker {\n  outputs {\n    ${entries}\n  }\n}`;
  const astOutputs = (source: string) => {
    const parsed = parseAshfoxProgram(source, file);
    assert.deepEqual(parsed.diagnostics, []);
    const stmt = parsed.file?.top.block.statements[0];
    assert.ok(stmt);
    const outputs = lowerOutputsStmt(stmt, file);
    assert.ok(outputs);
    return outputs;
  };
  const assertSpan = (span: SourceSpan, source: string, key: string) => {
    const offset = source.lastIndexOf(key);
    const column = offset - source.lastIndexOf('\n', offset);
    assert.deepEqual(span.start, { offset, line: 5, column });
    assert.deepEqual(span.end, {
      offset: offset + key.length,
      line: 5,
      column: column + key.length,
    });
  };
  for (const [format, key] of [
    ['glb', 'path'],
    ['java_block', 'namespace'],
    ['glb', 'constructor'],
  ] as const) {
    const source = modelWithOutputs(`${format} ${key} = "first"\n      ${key} = "second";`);
    const message = `Duplicate output attribute "${key}"`;
    const parsed = parseAssetSource(source, file);
    assert.equal(parsed.unit, null);
    assert.equal(parsed.diagnostics.length, 1);
    const [d] = parsed.diagnostics;
    assert.ok(
      d && d.code === 'asset.invalid-declaration' && d.path === file && d.message === message,
    );
    assertSpan(d.span, source, key);
    assert.throws(
      () => astOutputs(source),
      (error: unknown) => {
        assert.ok(error instanceof SourceFailureError && error.diagnostics.length === 1);
        const [diag] = error.diagnostics;
        assert.ok(
          diag?.location?.span &&
            diag.code === 'declaration.contract' &&
            diag.file === file &&
            diag.message === message,
        );
        assertSpan(diag.location.span, source, key);
        return true;
      },
    );
  }
  const valid = modelWithOutputs(
    'glb path = "marker.glb";\n    java_block namespace = "demo" path = "props/marker";',
  );
  const parsed = parseAssetSource(valid, file);
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.unit?.kind, 'asset');
  const expected = [
    { format: 'glb', modelPath: 'marker.glb' },
    { format: 'java_block', namespace: 'demo', modelPath: 'props/marker' },
  ];
  for (const outputs of [parsed.unit.outputs, astOutputs(valid)]) {
    assert.deepEqual(validateAssetDeclarations('model', outputs, [], file).outputs, expected);
  }
}

// 2. Source inspect reference ambiguity ranking & linear-time scaling.
{
  const sceneNode = (name: string, index: number): BoneNode => ({
    kind: 'bone',
    id: `node-${index}`,
    name,
    parentId: null,
    transform: { ...IDENTITY_TRANSFORM, position: [index, 1, 0] },
    visible: true,
  });
  const inspect = (source: string, nodes: readonly BoneNode[]) =>
    collectInspectRefs([{ path: 'scene.ashfox', source }], {
      document: {
        ...createProjectDocument({
          id: 'inspect',
          name: 'Inspect',
          revision: 'test',
          createdAt: '2026-01-01T00:00:00Z',
        }),
        scene: {
          roots: nodes.map((n) => n.id),
          nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
        },
      },
    });
  const ambiguous =
    'ashfox 1\nmodel scene {\n  group outer {\n    group inner {\n      bone tip {}\n      bone joint.end {}\n    }\n  }\n}';
  for (const [desc, names, first] of [
    ['exact ID wins', ['outer.inner.tip', 'rig/outer/inner/tip', 'tip', 'tip'], 2],
    ['exact symbol beats path/leaf', ['rig/outer/inner/tip', 'rig/tip', 'outer.inner.tip'], 2],
    [
      'shortened path beats later full/leaf',
      ['rig/tip', 'rig/inner/tip', 'outer/inner/tip', 'inner/tip'],
      1,
    ],
    ['prefixed full path beats later', ['rig/outer/inner/tip', 'outer/inner/tip', 'inner/tip'], 0],
    ['first slash-delimited leaf wins', ['rig/untip', 'rig/tip', 'other/deep/tip'], 1],
  ] as const) {
    const ref = inspect(ambiguous, names.map(sceneNode)).find(
      (e) => e.symbol === 'outer.inner.tip',
    );
    assert.equal(ref?.id, `node-${first}`, desc);
    assert.deepEqual(ref?.position, [first, 1, 0], desc);
  }
  const dotted = inspect(ambiguous, ['rig/end', 'rig/joint.end'].map(sceneNode)).find(
    (e) => e.symbol === 'outer.inner.joint.end',
  );
  assert.equal(dotted?.id, 'node-1');

  for (const [nodeCount, refCount] of [
    [2048, 256],
    [4096, 512],
  ] as const) {
    const src = `ashfox 1\nmodel scene {\n  group parts {\n    ${Array.from({ length: refCount }, (_, i) => `bone part_${i} {}`).join('\n')}\n  }\n}`;
    let nameReads = 0;
    const nodes = Array.from({ length: nodeCount }, (_, i): BoneNode => {
      const m = i - nodeCount + refCount;
      const name = m < 0 ? `rig/unused/node_${i}` : `rig/parts/part_${m}`;
      return {
        ...sceneNode(name, i),
        get name() {
          nameReads += 1;
          return name;
        },
      };
    });
    const refs = inspect(src, nodes);
    assert.deepEqual(
      refs.slice(2).map((r) => r.id),
      nodes.slice(-refCount).map((n) => n.id),
    );
    assert.ok(nameReads <= nodeCount * 2, `${refCount} refs read ${nameReads} names`);
  }
}

// 3. Non-empty source line counting & monolithic entry thresholds across sound/sprite/structure.
{
  for (const [source, expected] of [
    ['', 0],
    ['\n\r\n \t\v\f\r\u00a0\u1680\u2003\u2028\u2029\u202f\u205f\u3000\ufeff\n', 0],
    ['one\r\ntwo\rthree\u2028four\u2029five\n\t\n  six', 3],
    ['\u0085\n\u200b\n\u180e\n😀\n', 4],
  ] as const) {
    assert.equal(countNonEmptySourceLines(source), expected);
  }
  const compile = (kind: string, source: string) => {
    const relativePath = `${kind}s/sample.ashfox`;
    const cfg = makeDirectoryConfig({
      name: 'source-lines',
      packageName: 'samples',
      entries: [{ name: 'sample', path: relativePath }],
      buildDir: 'build',
    });
    return compileDirectoryWorkspace(cfg, [{ path: `assets/${relativePath}`, source }]);
  };
  const sound = `ashfox 1\nsound sample {\n  profile = ui; duration = 100ms; seed = 7;\n  voice a : noise { color = white; gain = 0 -> 0.5 -> 0; }\n  voice b : noise { color = pink; gain = 0 -> 0.5 -> 0; }\n  voice c : noise { color = white; gain = 0 -> 0.5 -> 0; }\n  seq main {\n    step one { voice = a; at = 0ms; duration = 30ms; }\n    step two { voice = b; at = 30ms; duration = 30ms; }\n    step three { voice = c; at = 60ms; duration = 30ms; }\n  }\n  master { peak = -2db; }\n}`;
  const sprite = `ashfox 1\nsprite sample {\n  profile = item; canvas = (64px, 64px);\n  resource a : material { ramp { mode = auto; base = #c94040; preset = organic; } }\n  resource b : material { ramp { mode = auto; base = #4060c9; preset = organic; } }\n  resource c : material { ramp { mode = auto; base = #40c960; preset = organic; } }\n  resource d : material { ramp { mode = auto; base = #c9a040; preset = organic; } }\n  ellipse one { at = (20px, 20px); rx = 10px; ry = 10px; material = a; shade { form = round; light = top_left; contrast = 2; specular = 1; } }\n  ellipse two { at = (44px, 20px); rx = 10px; ry = 10px; material = b; shade { form = round; light = top_left; contrast = 2; specular = 1; } }\n  ellipse three { at = (20px, 44px); rx = 10px; ry = 10px; material = c; shade { form = round; light = top_left; contrast = 2; specular = 1; } }\n  ellipse four { at = (44px, 44px); rx = 10px; ry = 10px; material = d; shade { form = round; light = top_left; contrast = 2; specular = 1; } }\n}`;
  const structure = `ashfox 1\nstructure sample {\n  size = (4b, 4b, 4b); palette { stone = stone_bricks; }\n  prefab First { set { at = (0b, 0b, 0b); block = stone; } }\n  prefab Second { set { at = (0b, 0b, 0b); block = stone; } }\n  prefab Third { set { at = (0b, 0b, 0b); block = stone; } }\n  place First { at = (1b, 0b, 1b); rotate = 0; }\n  place Second { at = (1b, 0b, 2b); rotate = 0; }\n  place Third { at = (2b, 0b, 1b); rotate = 0; }\n}`;

  const commentLines = 'x\r\n \t\n';
  const scaleLines = Math.floor((8 * 1024 * 1024) / commentLines.length);
  assert.equal(countNonEmptySourceLines(commentLines.repeat(scaleLines)), scaleLines);

  const assertMonolithic = (source: string, kind: string, lines: number) => {
    const result = compile(kind, source);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics.length, 1);
    const diag = result.diagnostics[0]!;
    const p = `assets/${kind}s/sample.ashfox`;
    const code = `${kind}.monolithic-entry`;
    if (kind === 'sound') {
      assert.equal(diag.file, '.ashfoxworkspace');
      assert.equal(diag.code, 'workspace.compile');
      assert.ok(diag.message.startsWith(`${p}: ${code}: `));
    } else {
      assert.equal(diag.file, p);
      assert.equal(diag.code, code);
    }
    assert.ok(diag.message.includes(`across ${lines} non-empty lines`));
  };
  for (const [kind, base, threshold] of [
    ['sound', sound, 140],
    ['sprite', sprite, 120],
    ['structure', structure, 140],
  ] as const) {
    const baseLines = base.split('\n').length;
    const atThreshold = `${base}\r\n/*\r\n${commentLines.repeat(threshold - baseLines - 2)}*/`;
    assert.ok(compile(kind, atThreshold).ok);
    assertMonolithic(`${atThreshold}\n// one more`, kind, threshold + 1);
    const prefix = `${base}\r\n/*\r\n`;
    const nearLines = Math.floor(
      (PROJECT_SOURCE_MAX_CODE_UNITS - prefix.length - 2) / commentLines.length,
    );
    assertMonolithic(
      `${prefix}${commentLines.repeat(nearLines)}*/`,
      kind,
      baseLines + nearLines + 2,
    );
  }
}

// 4. Source budget: provenance file limits, bounded UTF-8 byte counting, and zero TextEncoder allocations.
{
  const MAX_FILES = 512;
  const MAX_BUNDLED = 1024;
  const MAX_BYTES = 8 * 1024 * 1024;
  const BUDGET_ERROR = {
    diagnostics: [
      {
        code: 'source.budget',
        file: '.ashfoxworkspace',
        message: 'Workspace source budget exceeded',
      },
    ],
  };
  const refEnc = new TextEncoder();
  for (const sample of [
    '',
    'ascii-only',
    'caf\u00e9',
    '\u0080\u07ff',
    '\u0800\u3042\uffff',
    '\u{1f3b5}\u{1d11e}',
    '\ud800',
    '\udfff',
    '\ud800a',
    '\ud800\u{1f3b5}',
    'a\u00e9\u3042\u{1f3b5}\ud800\udfff',
  ]) {
    const expected = refEnc.encode(sample).length;
    assert.equal(utf8ContractByteLength(sample), expected);
    assert.equal(utf8ContractByteLength(sample, expected), expected);
    if (expected > 0) assert.ok(utf8ContractByteLength(sample, expected - 1) > expected - 1);
  }

  const buildExactUtf8 = (unit: string, unitBytes: number, target: number) =>
    unit.repeat(Math.floor(target / unitBytes)) + 'a'.repeat(target % unitBytes);
  const fileEntry = (path: string, source: string): DirectoryFile => ({ path, source });
  const throwingFile = (path: string, onRead: () => void): DirectoryFile => ({
    path,
    get source(): string {
      onRead();
      throw new Error(`unexpected source read for ${path}`);
    },
  });
  const boundaryFixtures = (
    [
      ['ascii', 'a', 1],
      ['2-byte', '\u00e9', 2],
      ['3-byte', '\u3042', 3],
      ['4-byte-surrogate-pair', '\u{1f3b5}', 4],
      ['lone-high-surrogate', '\ud800', 3],
      ['lone-low-surrogate', '\udfff', 3],
    ] as const
  ).map(([label, unit, unitBytes]) => ({
    label,
    exact: buildExactUtf8(unit, unitBytes, MAX_BYTES),
    overByOne: buildExactUtf8(unit, unitBytes, MAX_BYTES + 1),
    halfExact: buildExactUtf8(unit, unitBytes, MAX_BYTES / 2),
    halfPlusOne: buildExactUtf8(unit, unitBytes, MAX_BYTES / 2 + 1),
  }));

  const originalEncode = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = () => {
    throw new Error('unexpected TextEncoder.prototype.encode call');
  };
  try {
    const exactFiles = Array.from({ length: MAX_FILES }, (_, i) => fileEntry(`f${i}.ashfox`, ''));
    assertSourceBudget(exactFiles);
    let overReads = 0;
    const overFiles = Array.from({ length: MAX_FILES + 1 }, (_, i) =>
      throwingFile(`over${i}.ashfox`, () => (overReads += 1)),
    );
    assert.throws(() => assertSourceBudget(overFiles), BUDGET_ERROR);
    assert.equal(overReads, 0);

    const stdFiles = Array.from({ length: MAX_BUNDLED + 1 }, (_, i) =>
      fileEntry(`library/std/test/module_${i}.ashfox`, 'bundled'),
    );
    const bundled = new Map(stdFiles.map((f, i) => [`std/test/module_${i}`, f.source]));
    const bundledFile = stdFiles[0]!;
    assertSourceBudget([...exactFiles, bundledFile], bundled);
    assert.throws(() => assertSourceBudget(overFiles, bundled), BUDGET_ERROR);
    assert.equal(overReads, 0);

    for (const wf of [
      fileEntry(bundledFile.path, 'modified'),
      fileEntry('library/std/test/unknown.ashfox', bundledFile.source),
      fileEntry('library/std/x.ashfox', bundledFile.source),
    ]) {
      assertSourceBudget([...exactFiles.slice(1), wf], bundled);
      assert.throws(() => assertSourceBudget([...exactFiles, wf], bundled), BUDGET_ERROR);
    }
    const consumeBundled = assertSourceBudget(
      [...exactFiles, ...stdFiles.slice(0, MAX_BUNDLED - 1)],
      bundled,
    );
    consumeBundled(bundledFile.source);
    assert.throws(() => consumeBundled(bundledFile.source), BUDGET_ERROR);
    assert.throws(() => assertSourceBudget(stdFiles, bundled), BUDGET_ERROR);

    for (const fx of boundaryFixtures) {
      if (fx.label !== 'ascii') assert.ok(fx.overByOne.length <= MAX_BYTES);
      assertSourceBudget([fileEntry(`${fx.label}-exact.ashfox`, fx.exact)]);
      assert.throws(
        () => assertSourceBudget([fileEntry(`${fx.label}-over.ashfox`, fx.overByOne)]),
        BUDGET_ERROR,
      );
      assertSourceBudget([
        fileEntry(`${fx.label}-a.ashfox`, fx.halfExact),
        fileEntry(`${fx.label}-b.ashfox`, fx.halfExact),
        fileEntry(`${fx.label}-empty.ashfox`, ''),
      ]);
      let laterReads = 0;
      assert.throws(
        () =>
          assertSourceBudget([
            fileEntry(`${fx.label}-first.ashfox`, fx.halfExact),
            fileEntry(`${fx.label}-second.ashfox`, fx.halfPlusOne),
            throwingFile(`${fx.label}-later.ashfox`, () => (laterReads += 1)),
          ]),
        BUDGET_ERROR,
      );
      assert.equal(laterReads, 0);
    }

    const sharedLimit = fileEntry(
      'workspace.ashfox',
      'a'.repeat(MAX_BYTES - bundledFile.source.length),
    );
    assertSourceBudget([sharedLimit, bundledFile], bundled);
    const consumeBytes = assertSourceBudget([sharedLimit], bundled);
    consumeBytes(bundledFile.source);
    assert.throws(() => consumeBytes('a'), BUDGET_ERROR);
    assert.throws(
      () =>
        assertSourceBudget(
          [fileEntry(sharedLimit.path, sharedLimit.source + 'a'), bundledFile],
          bundled,
        ),
      BUDGET_ERROR,
    );

    let fastPathLaterReads = 0;
    assert.throws(
      () =>
        assertSourceBudget([
          fileEntry('huge.ashfox', 'x'.repeat(MAX_BYTES + 1024)),
          throwingFile('never-read.ashfox', () => (fastPathLaterReads += 1)),
        ]),
      BUDGET_ERROR,
    );
    assert.equal(fastPathLaterReads, 0);
  } finally {
    TextEncoder.prototype.encode = originalEncode;
  }
}

console.log('source: output attrs, inspect refs, source lines and source budget ok');
