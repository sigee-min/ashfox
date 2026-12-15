import assert from 'node:assert/strict';

import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';

import { mergeStyle, styleBody } from '../../../src/compiler/program/asset/styleMerge';
import { lowerAssetTextures } from '../../../src/compiler/program/asset/textureBinding';
import { textureOperations } from '../../../src/compiler/program/asset/texturePlan';
import type { ProgramTexturePattern } from '../../../src/project/program/syntax/contract';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { compileDirectoryWorkspace } from '../../support/camera';

const workspaceConfig = (entryName = 'main', path = 'main.ashfox'): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'demo',
    packages: [
      {
        name: 'demo',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entryName, path }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const compileSingle = (source: string) =>
  compileDirectoryWorkspace(workspaceConfig(), [{ path: 'assets/models/main.ashfox', source }]);

const autoPackedSource = (chartsOrder: 'normal' | 'reversed'): string => {
  const cA = `chart body { layout = box; coverage = opaque; }`;
  const cB = `chart badge { layout = flat; coverage = opaque; }`;
  const tA = `chart body { layout = box; fill = coat; }`;
  const tB = `chart badge { layout = flat; fill = crest; }`;
  const contractCharts = chartsOrder === 'normal' ? `${cA}\n    ${cB}` : `${cB}\n    ${cA}`;
  const textureCharts = chartsOrder === 'normal' ? `${tA}\n      ${tB}` : `${tB}\n      ${tA}`;
  return `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root {
      parent = none; role = root;
      frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource Skin : surface_contract {
    ${contractCharts}
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture main_tex {
      background = bg; background_alpha = 255;
      palette {
        bg = #101010;
        coat = (#402010, #804020, #c06030);
        crest = (#906010, #ffd060, #fff0a0);
      }
      ${textureCharts}
      grain clustered { seed = 11; }
      tone voxel;
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso { at = (-2u, 0u, -2u); size = (4u, 6u, 4u); surface = skin.body; }
        plane crest { at = (-1u, 6u, 0u); size = (2u, 2u); u_axis = (1u, 0u, 0u); v_axis = (0u, 1u, 0u); surface = skin.badge; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body {
    skeleton = R;
    skin = coat;
  }
}`;
};

// 1. Omitted contract atlas, omitted chart sizes, omitted chart origins compile & auto-pack deterministically.
const normal = compileSingle(autoPackedSource('normal'));
const reversed = compileSingle(autoPackedSource('reversed'));
assert.equal(normal.ok, true, normal.ok ? '' : JSON.stringify(normal.diagnostics));
assert.equal(reversed.ok, true);
if (normal.ok && reversed.ok) {
  assert.equal(normal.products[0]?.kind, 'model');
  assert.equal(reversed.products[0]?.kind, 'model');
  if (normal.products[0]?.kind === 'model' && reversed.products[0]?.kind === 'model') {
    const texA = Object.values(normal.products[0].model.textures)[0]!;
    const texB = Object.values(reversed.products[0].model.textures)[0]!;
    assert.ok(texA.width >= 16 && texA.height >= 16);
    assert.equal(texA.width, texB.width);
    assert.equal(texA.height, texB.height);
    assert.equal(texA.source.contentHash, texB.source.contentHash);
  }
}

const normalSource = autoPackedSource('normal');
for (const invalid of [
  normalSource.replace('coverage = opaque;', 'size = 16px; coverage = opaque;'),
  normalSource.replace('fill = coat;', 'at = (0px, 0px); fill = coat;'),
  normalSource.replace(
    'plane crest {',
    'cube torso2 { at = (4u, 0u, 0u); size = (2u, 2u, 2u); surface = skin.body; }\n        plane crest {',
  ),
  normalSource.replace('texture main_tex {', 'texture main_tex {\n      atlas = (8px, 8px);'),
]) {
  assert.notEqual(invalid, normalSource);
  assert.equal(compileSingle(invalid).ok, false);
}

// Pin the original paint identities for these two pre-key atlas byte fixtures.
const pairedSource = (edge: number) =>
  autoPackedSource('normal')
    .replace('fill = coat;', 'paint_key=coat_fb46480be0e9__body; fill = coat;')
    .replace('fill = crest;', 'paint_key=coat_fb46480be0e9__badge; fill = crest;')
    .replace(
      '  component Body {',
      `  resource Trim : surface_contract {
  chart panel { layout = flat; coverage = opaque; }
  material = opaque;
}
surface trim: Trim {
  material = opaque;
  texture trim_tex {
    background = bg; background_alpha = 255;
    palette { bg = #101010; stripe = (#402010, #804020, #c06030); }
    chart panel { layout = flat; paint_key=trim_534d01fcee80__panel; fill = stripe; }
    grain clustered { seed = 11; }
    tone voxel;
  }
}
component Body {`,
    )
    .replace(
      'requires surface skin: Skin;',
      'requires surface skin: Skin; requires surface border: Trim;',
    )
    .replace(
      'plane crest {',
      `plane panel { at = (0u, 10u, 0u); size = (${edge}u, ${edge}u); u_axis = (1u, 0u, 0u); v_axis = (0u, 1u, 0u); surface = border.panel; }
plane crest {`,
    )
    .replace('skin = coat;', 'skin = coat; border = trim;');

const observeAtlas = (source: string) => {
  const workspace = workspaceFixture([{ path: 'assets/models/main.ashfox', source }], {
    root: 'assets/models',
    packageName: 'demo',
  });
  const resolved = resolveWorkspaceEntryCompilation(workspace, {
    packageName: 'demo',
    entryName: 'main',
  });
  assert.ok(resolved.ok, resolved.ok ? '' : JSON.stringify(resolved.diagnostics));
  const hir = buildAssetHir(resolved.value.closure);
  assert.ok(hir.ok, hir.ok ? '' : JSON.stringify(hir.diagnostics));
  const instantiated = instantiateAsset(hir.hir);
  assert.ok(instantiated.ok, instantiated.ok ? '' : JSON.stringify(instantiated.diagnostics));

  const dimensions: number[][] = [];
  let summaries = 0;
  const result = lowerAssetTextures(hir.hir, instantiated.ir, {
    rasterizeTextureSpec(width, height, spec) {
      dimensions.push([width, height]);
      return textureOperations.rasterizeTextureSpec(width, height, spec);
    },
    encodeCanonicalPngSummary(raster) {
      summaries++;
      return textureOperations.encodeCanonicalPngSummary(raster);
    },
  });
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const plans = result.plans.map((plan) => [
    plan.texture.name,
    plan.texture.source.contentHash,
    Object.values(plan.charts).map((c) => [c.id, c.origin, c.width, c.height]),
  ]);
  return { dimensions, summaries, plans };
};
assert.deepEqual(observeAtlas(pairedSource(48)), {
  dimensions: [
    [64, 64],
    [64, 64],
  ],
  summaries: 2,
  plans: [
    [
      'coat',
      'sha256:aade27e6909b493c3892e82be25ff3b2ffed2caab8272d85608edebfe5726326',
      [
        ['badge', [19, 1], 2, 2],
        ['body', [1, 1], 16, 10],
      ],
    ],
    [
      'trim',
      'sha256:3ba194603fd06d67ccc5e25c008b1abe1422b2e127ccfb7334d0b311e34c8a2e',
      [['panel', [1, 1], 48, 48]],
    ],
  ],
});
assert.deepEqual(observeAtlas(pairedSource(2)), {
  dimensions: [
    [32, 16],
    [32, 16],
  ],
  summaries: 2,
  plans: [
    [
      'coat',
      'sha256:f920350f410a8aa7831d9272b70d3425b16ea67c664a6e77d1c9a16596eb4790',
      [
        ['badge', [19, 1], 2, 2],
        ['body', [1, 1], 16, 10],
      ],
    ],
    [
      'trim',
      'sha256:c725ca02074aecadc9988628376633aecd1ee273008abb6e8c5def1cac9c50f5',
      [['panel', [1, 1], 2, 2]],
    ],
  ],
});
for (const key of ['', 'paint_key=shared;']) {
  const source = pairedSource(2).replace(/paint_key=(coat_\w+__body|trim_\w+__panel);/g, key);
  assert.ok(compileSingle(source).ok);
}
const incompatible = compileSingle(
  pairedSource(2).replace('texture trim_tex {', 'texture trim_tex { atlas = (16px, 16px);'),
);
assert.equal(incompatible.ok, false);
if (!incompatible.ok)
  assert.ok(
    incompatible.diagnostics.some((d) => d.code === 'asset.texture.resolution-mismatch'),
    JSON.stringify(incompatible.diagnostics),
  );

// Styles are erased before texture planning. A component can require a single surface directly.
const inferred = autoPackedSource('normal')
  .replace(/resource Skin : surface_contract [\s\S]*?surface coat: Skin/, 'surface coat')
  .replace('skin: Skin', 'skin: coat');
const styled = (styles: string, parent: string, body = '') =>
  compileSingle(
    inferred
      .replace('surface coat {', styles + ' surface coat {')
      .replace(
        'chart body { layout = box; fill = coat; }',
        'chart body : ' + parent + ' { ' + body + ' }',
      ),
  );
const baseStyle = 'style Base { fill=coat; pattern ao { strength=0.4;radius=0.8u; } }';
const variants = styled(
  baseStyle + ' style Second:Base { fill=crest; } style Third:Second { pattern ao=none; }',
  'Third',
  'fill=coat;',
);
assert.equal(variants.ok, true, variants.ok ? '' : JSON.stringify(variants.diagnostics));
if (
  variants.ok &&
  normal.ok &&
  variants.products[0]?.kind === 'model' &&
  normal.products[0]?.kind === 'model'
) {
  assert.equal(
    Object.values(variants.products[0].model.textures)[0]!.source.contentHash,
    Object.values(normal.products[0].model.textures)[0]!.source.contentHash,
  );
}
const paint = styled(
  'style Steel {fill=ramp(#8a929c,metal);pattern gradient{to=fill.light;axis=y;space=model;soft=0.35;} pattern blotch{paint=#7a4a2c;density=0.2;}}',
  'Steel',
);
assert.equal(paint.ok, true, paint.ok ? '' : JSON.stringify(paint.diagnostics));
for (const [styles, parent, code] of [
  ['style A:B{} style B:A{}', 'A', 'asset.style-cycle'],
  ['style A{} style B:A{} style C:B{} style D:C{}', 'D', 'asset.style-depth'],
  ['', 'Unknown', 'asset.unresolved-symbol'],
] as const) {
  const result = styled(styles, parent);
  assert.equal(result.ok, false);
  if (!result.ok)
    assert.ok(
      result.diagnostics.some((d) => d.code === code),
      JSON.stringify(result.diagnostics),
    );
}

// A second implementation must name an explicit shared contract.
const invalidSharing = compileSingle(
  inferred.replace(
    'component Body {',
    'surface second: coat { material=opaque; } component Body {',
  ),
);
assert.equal(invalidSharing.ok, false);
if (!invalidSharing.ok)
  assert.ok(invalidSharing.diagnostics.some((d) => d.code === 'asset.symbol-kind'));
const replaced = styled(baseStyle, 'Base', 'pattern ao {strength=0.2;radius=0.5u;}');
assert.equal(replaced.ok, true, replaced.ok ? '' : JSON.stringify(replaced.diagnostics));

const inheritedMask = compileSingle(
  inferred
    .replace(
      'surface coat {',
      'style Badge {fill=crest; mask {rect center {at=(0px, 0px);size=(1px, 1px);}}} surface coat {',
    )
    .replace('material = opaque;', 'material = cutout;')
    .replace('background_alpha = 255;', 'background_alpha = 0;')
    .replace(
      'chart badge { layout = flat; fill = crest; }',
      'chart badge : Badge { layout = flat;}',
    ),
);
assert.equal(
  inheritedMask.ok,
  true,
  inheritedMask.ok ? '' : JSON.stringify(inheritedMask.diagnostics),
);

const maskWorkspace = workspaceFixture(
  [
    {
      path: 'dragon/styles.ashfox',
      source: `ashfox 1
module styles {
  resource M : mask { rect original { at=(0px, 0px); size=(1px, 1px); } }
  export style Badge { fill=crest; mask=M; }
}`,
    },
    {
      path: 'dragon/main.ashfox',
      source: inferred
        .replace(
          'model main {',
          `model main {
        import "./styles.ashfox" { Badge };
        resource M : mask { rect local { at=(1px, 1px); size=(1px, 1px); } }`,
        )
        .replace('material = opaque;', 'material = cutout;')
        .replace('background_alpha = 255;', 'background_alpha = 0;')
        .replace(
          'chart badge { layout = flat; fill = crest; }',
          'chart badge : Badge { layout = flat;}',
        ),
    },
  ],
  { modules: [{ subpath: './styles', path: 'styles.ashfox' }] },
);
const maskEntry = resolveWorkspaceEntryCompilation(maskWorkspace, {
  packageName: 'dragon',
  entryName: 'main',
});
assert.ok(maskEntry.ok, maskEntry.ok ? '' : JSON.stringify(maskEntry.diagnostics));
const masked = buildAssetHir(maskEntry.value.closure);
assert.ok(masked.ok, masked.ok ? '' : JSON.stringify(masked.diagnostics));
const badge = Object.values(masked.hir.surfaces)[0]!.textureSource?.payload.statements.find(
  (s) => s.kind === 'chart' && s.id === 'badge',
);
assert.ok(badge?.kind === 'chart');
const mask = badge.statements.find((s) => s.kind === 'mask');
assert.ok(mask?.source.kind === 'inline');
assert.deepEqual(
  mask.source.shapes.map((s) => s.id),
  ['original'],
);

const maskAssignment = 'mask=M;';
for (const target of ['style', 'style-with-override', 'chart']) {
  for (const count of [0, 1, 2]) {
    const local = maskAssignment.repeat(count);
    const styleMask = target === 'chart' ? '' : local;
    const chartMask =
      target === 'style-with-override' ? maskAssignment : target === 'chart' ? local : '';
    for (const parent of [' '.repeat(maskAssignment.length), maskAssignment]) {
      const source = inferred
        .replace(
          'surface coat {',
          `resource M : mask { rect m { at=(0px, 0px); size=(1px, 1px); } }
          style Base { fill=crest; ${parent} }
          style Badge:Base { ${styleMask} }
          surface coat {`,
        )
        .replace('material = opaque;', 'material = cutout;')
        .replace('background_alpha = 255;', 'background_alpha = 0;')
        .replace(
          'chart badge { layout = flat; fill = crest; }',
          `chart badge : Badge { layout = flat; ${chartMask} }`,
        );
      const entry = resolveWorkspaceEntryCompilation(
        workspaceFixture([{ path: 'dragon/main.ashfox', source }]),
        { packageName: 'dragon', entryName: 'main' },
      );
      assert.ok(entry.ok, entry.ok ? '' : JSON.stringify(entry.diagnostics));
      const result = buildAssetHir(entry.value.closure);
      assert.equal(result.ok, count < 2, `${target} parent=${parent} local=${local}`);
      if (result.ok) {
        const charts = Object.values(result.hir.surfaces)[0]!.textureSource?.payload.statements;
        const chart = charts?.find((s) => s.kind === 'chart' && s.id === 'badge');
        assert.ok(chart?.kind === 'chart');
        const masks = chart.statements.filter((s) => s.kind === 'mask');
        assert.deepEqual(
          masks.map((m) => m.span.start.offset),
          styleMask || chartMask || parent.trim() ? [source.lastIndexOf(maskAssignment)] : [],
        );
      } else {
        const offset = source.indexOf(local) + maskAssignment.length;
        const duplicates = result.diagnostics.filter(
          (d) => d.code === 'asset.chart-coverage-mismatch',
        );
        assert.equal(duplicates.length, 1);
        const duplicate = duplicates[0]!;
        assert.equal(duplicate.path, 'dragon/main.ashfox');
        assert.equal(duplicate.span.start.offset, offset);
        assert.equal(duplicate.span.end.offset, offset + maskAssignment.length);
      }
    }
  }
}

const position = { offset: 0, line: 1, column: 1 };
const pattern = (algorithm: ProgramTexturePattern['algorithm']): ProgramTexturePattern => ({
  kind: 'pattern',
  algorithm,
  properties: [],
  span: { start: position, end: position },
});
for (const size of [32, 64]) {
  let reads = 0;
  const removals = new Proxy<ProgramTexturePattern['algorithm'][]>(Array(size).fill('edge'), {
    get(target, key, receiver) {
      if (typeof key === 'string' && Number.isInteger(Number(key))) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const base = Array.from({ length: size }, () => pattern('ao'));
  assert.equal(
    mergeStyle(styleBody(base), { parent: null, removals, statements: [] }, () => assert.fail()),
    base,
  );
  assert.equal(reads, size);
}
const first = pattern('ao');
const last = pattern('gradient');
const replacement = pattern('stripe');
const added = pattern('blotch');
const merged = mergeStyle(
  styleBody([first, pattern('edge'), pattern('stripe'), last]),
  {
    parent: null,
    removals: ['edge', 'edge'],
    statements: [added, replacement],
  },
  (count) => assert.equal(count, 6),
);
assert.deepEqual(merged, [first, replacement, last, added]);
assert.equal(merged[1], replacement);

const toneAndDesign = inferred
  .replace('surface coat {', 'design fill { base: unit = 4u; } surface coat {')
  .replace(
    'chart body { layout = box; fill = coat; }',
    'chart body { layout = box; fill=coat; pattern gradient { to=fill.base; axis=y; space=model; soft=0.35; } }',
  );
assert.deepEqual(
  observeAtlas(toneAndDesign.replace('size = (4u, 6u', 'size = (fill.base, 6u')),
  observeAtlas(toneAndDesign.replace('to=fill.base', 'to=#804020')),
);

for (const [key, error] of [
  ['same', 'duplicate'],
  ['42', 'invalid'],
] as const) {
  const invalid = normalSource.replaceAll('fill =', 'paint_key=' + key + '; fill =');
  const result = compileSingle(invalid);
  assert.ok(!result.ok);
  const code = 'asset.texture.' + error + '-paint-key';
  assert.ok(result.diagnostics.some((d) => d.code === code));
}
for (const key of ['', 'paint_key=independent;']) {
  const custom = normalSource.replace('fill = coat;', key + 'fill = coat;');
  const renamed = custom.replaceAll('body', 'aardvark').replaceAll('badge', 'zigzag');
  const paint = (source: string) => {
    const result = compileSingle(source);
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    const item = result.products[0]!;
    assert.ok(item.kind === 'model');
    return Object.values(item.model.textures).map(({ raster, pbr }) => [raster, pbr]);
  };
  assert.deepEqual(paint(renamed), paint(custom));
}
