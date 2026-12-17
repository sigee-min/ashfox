import { createHash } from 'node:crypto';
import { parseSpriteSource } from '../../src/project/sprite/source';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import assert from 'node:assert/strict';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { sampleMask } from '../../src/textures/shape/mask';
import { compileAssetWorkspaceEntry } from '../../src/compiler/program/asset/compile';
import { buildAssetHir } from '../../src/compiler/program/asset/hir';
import { resolveWorkspaceEntryCompilation } from '../../src/project/workspace/graph';
import { compileWorkspace, rig, root, surface, workspaceFor } from './asset/parserfixture';

const parse = (shapes: string) =>
  parseAssetSource(`ashfox 1
module shapes { export resource Crest : mask { ${shapes} } }`);
const sample = (shapes: string, density: 1 | 2 | 4 = 1) => {
  const parsed = parse(shapes);
  assert.deepEqual(parsed.diagnostics, []);
  const mask = parsed.unit?.declarations[0];
  assert.ok(mask?.kind === 'mask');
  return sampleMask(mask.shapes, 12 * density, 12 * density, density);
};

const capsule = 'capsule lock { from = (3px, 1px); to = (8px, 11px); radius = 2px; mirror = x; }';
const trim = 'rect trim { mode = subtract; at = (0px, 10px); size = (12px, 2px); }';
const repeated =
  'circle dots { at = (2px, 2px); radius = 1.5px; repeat { count = 3; step = (4px, 0px); } }';
const clip = 'rect clip { mode = intersect; at = (0px, 0px); size = (6px, 12px); }';
const rows = sample(repeated + clip);
assert.ok(rows.ok);
assert.equal(rows.bits.slice(12, 24), '011001000000');
assert.equal(sample(trim).ok, false);
assert.equal(sample(capsule + 'rect far { at = (16px, 0px); size = (2px, 4px); }').ok, false);
assert.equal(
  sample(capsule + 'rect erase { mode = subtract; at = (0px, 0px); size = (12px, 12px); }').ok,
  false,
);
for (const bad of [
  '',
  'rect a { stray = 2px; }',
  repeated + repeated,
  repeated.replace('3;', '0;'),
  capsule.replace('2px', '2'),
]) {
  assert.ok(parse(bad).diagnostics.length);
}

const silhouette = (source: string, density: 1 | 2 | 4) => {
  const result = sample(source, density);
  assert.ok(result.ok);
  return [...result.bits].flatMap((bit, i) =>
    bit === '1'
      ? [
          [
            ((i % (12 * density)) + 0.5) / density,
            (Math.floor(i / (12 * density)) + 0.5) / density,
          ] as const,
        ]
      : [],
  );
};
for (const source of [
  capsule + trim,
  repeated,
  'rect soft { at = (2px, 2px); size = (8px, 8px); radius = 2px; chamfer = 1px; }',
]) {
  const base = silhouette(source, 1);
  for (const d of [2, 4] as const) {
    const high = silhouette(source, d);
    // Measure distance to the covered texel squares, including their outer edges.
    for (const [from, to, sourceHalf, targetHalf] of [
      [base, high, 0.5, 0.5 / d],
      [high, base, 0.5 / d, 0.5],
    ] as const) {
      for (const [x, y] of from) {
        for (const dx of [-sourceHalf, sourceHalf])
          for (const dy of [-sourceHalf, sourceHalf]) {
            assert.ok(
              to.some(
                ([u, v]) =>
                  Math.hypot(
                    Math.max(0, Math.abs(x + dx - u) - targetHalf),
                    Math.max(0, Math.abs(y + dy - v) - targetHalf),
                  ) <= 1,
              ),
              source,
            );
          }
      }
    }
  }
}
for (const source of [
  'ellipse oval { at = (6px, 5px); rx = 4px; ry = 3px; }',
  'polygon wing { points = [(1px,1px),(8px,1px),(5px,9px)]; }',
  'arc arc1 { at = (6px, 6px); radius = 3px; thickness = 1px; start_deg = 0deg; end_deg = 180deg; }',
  'ring loop { at = (5px, 5px); radius = 3px; thickness = 1px; }',
  'star sun { at = (5px, 5px); outer_r = 5px; inner_r = 2px; points = 5; }',
  'line stroke { from = (1px,1px); to = (8px,8px); thickness = 1px; }',
  'path bend { points = [(1px,1px),(8px,1px),(5px,9px)]; thickness = 1px; }',
])
  assert.equal(sample(source).ok, true, source);

const retired = parseAssetSource(surface.replace('at = (0px, 0px);', 'coverage = 1010;'));
assert.ok(
  retired.diagnostics.some((d) => d.code === 'asset.retired-coverage' && d.hint?.includes('mask')),
);
const maskedSurface = (reference: string, declarations: string) =>
  surface
    .replace('module surface {', `module surface { ${declarations}`)
    .replace(
      'export resource Skin : surface_contract {',
      'export resource Skin : surface_contract { chart mark { layout = flat; coverage = binary; }',
    )
    .replace(
      'texture atlas {',
      `texture atlas { chart mark { layout = flat; mask = ${reference}; }`,
    );

const checkMasks = (source: string) => {
  const workspace = workspaceFor(root, {
    surface: source,
    rig: rig.replace('module rig {', `module rig { export resource Crest : mask { ${capsule} }`),
  });
  const compiled = compileAssetWorkspaceEntry(workspace, {
    packageName: 'dragon',
    entryName: 'boss',
  });
  const resolved = resolveWorkspaceEntryCompilation(workspace, {
    packageName: 'dragon',
    entryName: 'boss',
  });
  assert.ok(resolved.ok, resolved.ok ? '' : JSON.stringify(resolved.diagnostics));
  const result = buildAssetHir(resolved.value.closure);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  return {
    hir: result.hir,
    diagnostics: compiled.ok
      ? []
      : compiled.diagnostics.filter((d) => d.code.startsWith('asset.unused-')),
  };
};

const imported = maskedSurface('r.Crest', 'import "./rig.ashfox" as r;');
const result = checkMasks(imported);
assert.deepEqual(result.diagnostics, []);
const local = checkMasks(maskedSurface('LunarNotch', `resource LunarNotch : mask { ${capsule} }`));
assert.deepEqual(local.diagnostics, []);
const shadow = checkMasks(
  maskedSurface('r.Crest', `import "./rig.ashfox" as r; resource Crest : mask { ${capsule} }`),
);
assert.deepEqual(
  shadow.diagnostics.map((d) => d.code),
  ['asset.unused-declaration'],
);
assert.match(shadow.diagnostics[0]!.message, /"Crest"/);
const chart = Object.values(result.hir.surfaces)[0]?.textureSource?.payload.statements.find(
  (s) => s.kind === 'chart' && s.id === 'mark',
);
assert.ok(chart?.kind === 'chart');
const mask = chart.statements[0];
assert.ok(mask?.kind === 'mask' && mask.source.kind === 'inline');
assert.equal(mask.source.shapes[0]?.shape.kind, 'capsule');
assert.equal(compileWorkspace(root, { surface: imported }).ok, false);

// Canonical rectangle and capsule PNGs with SDF metal shading.
const expectedPngHashes = [
  'b2aec8435a964d43bf4168751f40b71d8aeb2c64bff353b3689b00bc2c60c125',
  '43a9f4f78ac772de3f1e93ad2dd8382745768d46eee48b334af92d955a09ce87',
];
for (const [i, shape] of [
  'rect stamp { at = (2px, 3px); size = (60px, 58px); radius = 4px;',
  'capsule stamp { from = (4px, 8px); to = (50px, 42px); radius = 4px;',
].entries()) {
  const file = 'maskproof.ashfox';
  const parsed = parseSpriteSource(
    `ashfox 1
sprite maskproof {
 export resource ink : material { ramp { mode = auto; base = #097bda; preset = metal; } }
 profile = item;
 canvas = (64px, 64px);
 ${shape} material = ink; shade { form = round; model = metal; light = top_left; contrast = 2; } }
}`,
    file,
  );
  const r = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    file,
  );
  if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
  assert.equal(createHash('sha256').update(r.products[0]!.png).digest('hex'), expectedPngHashes[i]);
}
