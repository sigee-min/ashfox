import assert from 'node:assert/strict';

import { compileDirectoryWorkspace } from '../support/camera';
import { countNonEmptySourceLines } from '../../src/compiler/sourceLines';
import { PROJECT_SOURCE_MAX_CODE_UNITS } from '../../src/project/limits';

for (const [source, expected] of [
  ['', 0],
  ['\n\r\n \t\v\f\r\u00a0\u1680\u2003\u2028\u2029\u202f\u205f\u3000\ufeff\n', 0],
  ['one\r\ntwo\rthree\u2028four\u2029five\n\t\n  six', 3],
  ['\u0085\n\u200b\n\u180e\n😀\n', 4],
] as const) {
  assert.equal(countNonEmptySourceLines(source), expected, JSON.stringify(source));
}

const compile = (kind: string, source: string) => {
  const relativePath = `${kind}s/sample.ashfox`;
  const entryPath = `assets/${relativePath}`;
  const configuration = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'source-lines',
    packages: [
      {
        name: 'samples',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'sample', path: relativePath }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'build' },
    exports: [],
  });
  return compileDirectoryWorkspace(configuration, [{ path: entryPath, source }]);
};

const sound = `ashfox 1
sound sample {
  profile = ui; duration = 100ms; seed = 7;
  voice a : noise { color = white; gain = 0 -> 0.5 -> 0; }
  voice b : noise { color = pink; gain = 0 -> 0.5 -> 0; }
  voice c : noise { color = white; gain = 0 -> 0.5 -> 0; }
  seq main {
    step one { voice = a; at = 0ms; duration = 30ms; }
    step two { voice = b; at = 30ms; duration = 30ms; }
    step three { voice = c; at = 60ms; duration = 30ms; }
  }
  master { peak = -2db; }
}`;

const sprite = `ashfox 1
sprite sample {
  profile = item;
  canvas = (64px, 64px);
  resource a : material { ramp { mode = auto; base = #c94040; preset = organic; } }
  resource b : material { ramp { mode = auto; base = #4060c9; preset = organic; } }
  resource c : material { ramp { mode = auto; base = #40c960; preset = organic; } }
  resource d : material { ramp { mode = auto; base = #c9a040; preset = organic; } }
  ellipse one {
    cx = 20px; cy = 20px; rx = 10px; ry = 10px; material = a;
    shade { form = round; light = top_left; contrast = 2; specular = 1; }
  }
  ellipse two {
    cx = 44px; cy = 20px; rx = 10px; ry = 10px; material = b;
    shade { form = round; light = top_left; contrast = 2; specular = 1; }
  }
  ellipse three {
    cx = 20px; cy = 44px; rx = 10px; ry = 10px; material = c;
    shade { form = round; light = top_left; contrast = 2; specular = 1; }
  }
  ellipse four {
    cx = 44px; cy = 44px; rx = 10px; ry = 10px; material = d;
    shade { form = round; light = top_left; contrast = 2; specular = 1; }
  }
}`;

const structure = `ashfox 1
structure sample {
  size = (4b, 4b, 4b);
  palette { stone = stone_bricks; }
  prefab First { set { at = (0b, 0b, 0b); block = stone; } }
  prefab Second { set { at = (0b, 0b, 0b); block = stone; } }
  prefab Third { set { at = (0b, 0b, 0b); block = stone; } }
  place First { at = (1b, 0b, 1b); rotate = 0; }
  place Second { at = (1b, 0b, 2b); rotate = 0; }
  place Third { at = (2b, 0b, 1b); rotate = 0; }
}`;

const assertMonolithic = (source: string, kind: string, lines: number): void => {
  const result = compile(kind, source);
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 1, JSON.stringify(result.diagnostics));
  const diagnostic = result.diagnostics[0]!;
  const path = `assets/${kind}s/sample.ashfox`;
  const code = `${kind}.monolithic-entry`;
  if (kind === 'sound') {
    assert.equal(diagnostic.file, '.ashfoxworkspace', diagnostic.message);
    assert.equal(diagnostic.code, 'workspace.compile', diagnostic.message);
    assert.ok(diagnostic.message.startsWith(`${path}: ${code}: `), diagnostic.message);
  } else {
    assert.equal(diagnostic.file, path, diagnostic.message);
    assert.equal(diagnostic.code, code, diagnostic.message);
  }
  assert.ok(diagnostic.message.includes(`across ${lines} non-empty lines`), diagnostic.message);
};

// Each pattern adds one non-empty line and one whitespace-only line inside a block comment.
const commentLines = 'x\r\n \t\n';
const workspaceScaleLines = Math.floor((8 * 1024 * 1024) / commentLines.length);
assert.equal(
  countNonEmptySourceLines(commentLines.repeat(workspaceScaleLines)),
  workspaceScaleLines,
);

for (const [kind, base, threshold] of [
  ['sound', sound, 140],
  ['sprite', sprite, 120],
  ['structure', structure, 140],
] as const) {
  const baseLines = base.split('\n').length;
  const atThreshold = `${base}\r\n/*\r\n${commentLines.repeat(threshold - baseLines - 2)}*/`;
  const accepted = compile(kind, atThreshold);
  assert.ok(accepted.ok, accepted.ok ? undefined : JSON.stringify(accepted.diagnostics));
  assertMonolithic(`${atThreshold}\n// one more`, kind, threshold + 1);
  const prefix = `${base}\r\n/*\r\n`;
  const suffix = '*/';
  const padding = PROJECT_SOURCE_MAX_CODE_UNITS - prefix.length - suffix.length;
  const nearBudgetLines = Math.floor(padding / commentLines.length);
  const nearBudget = `${prefix}${commentLines.repeat(nearBudgetLines)}${suffix}`;
  assertMonolithic(nearBudget, kind, baseLines + nearBudgetLines + 2);
}
