import assert from 'node:assert/strict';

import { rasterizeCanonicalTexture } from '../../../src';
import { compileActors, quadrupedSource } from '../../support/actors';
import { compileDirectoryWorkspace } from '../../support/camera';

const workspaceConfig = (): string =>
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
          entries: [{ name: 'main', path: 'main.ashfox' }],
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

const rasterBytes = (
  width: number,
  height: number,
  raster: {
    readonly background: string;
    readonly backgroundAlpha: number;
    readonly alphaMode?: 'binary' | 'soft';
    readonly canvasDetails: Parameters<typeof rasterizeCanonicalTexture>[2]['canvasDetails'];
    readonly alphaMasks?: Parameters<typeof rasterizeCanonicalTexture>[2]['alphaMasks'];
  },
): Uint8Array =>
  rasterizeCanonicalTexture(width, height, {
    ...raster,
    alphaMasks: raster.alphaMasks ?? [],
  }).rgba.copy();

const pixelAt = (rgba: Uint8Array, width: number, x: number, y: number): string => {
  const offset = (y * width + x) * 4;
  return (
    '#' +
    [rgba[offset]!, rgba[offset + 1]!, rgba[offset + 2]!]
      .map((channel) => channel.toString(16).padStart(2, '0'))
      .join('')
  );
};

const lumAt = (rgba: Uint8Array, width: number, x: number, y: number): number => {
  const offset = (y * width + x) * 4;
  return 0.2126 * rgba[offset]! + 0.7152 * rgba[offset + 1]! + 0.0722 * rgba[offset + 2]!;
};

const painterlySource = (opts?: {
  readonly ao?: boolean;
  readonly stampProtect?: boolean;
  readonly emissive?: boolean;
  readonly stripe?: { readonly period: number; readonly phase: bigint };
}): string => `ashfox 1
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
    chart bare { layout = box; coverage = opaque; }
    chart styled { layout = box; coverage = opaque; }
    chart armor { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface wolf: Skin {
    material = opaque;
    texture fur {
      background = bg; background_alpha = 255;
      ${opts?.emissive ? 'render_mode = emissive;' : ''}
      palette {
        bg = #101010;
        coat = (#402010, #804020, #c06030);
        cream = (#705030, #b09060, #ffe0a0);
        trim = (#202020, #505050, #909090);
        stripe_c = (#303060, #5050a0, #8080e0);
        eye = #112233;
        patch = (#601010, #a02020, #e04040);
      }
      stamp dot { size = (2px, 2px); rect patch { at = (0px, 0px); size = (2px, 2px); fill = patch; } }
      chart bare { layout = box;
        fill = coat;
      }
      chart styled { layout = box;
        fill = coat;
        grain = none;
        pattern gradient { from = cream; to = coat; axis = y; space = local; soft = 0.0; }
        pattern border { paint = trim; width = 1px; edges = bottom; }
        face west { mirror = east; }
        face east {
          fill = stripe_c;
          grain = none;
          stamp dot { at = (0px, 0px); protect = ${opts?.stampProtect === false ? 'false' : 'true'}; }
        }
        ${opts?.ao ? 'pattern ao { strength = 0.9; radius = 2u; }' : ''}
      }
      chart armor { layout = box;
        fill = trim;
        grain = soft;
        pattern stripe { paint = cream; axis = u; period = ${opts?.stripe?.period ?? 3}px; width = 1px; phase = ${opts?.stripe?.phase ?? 0n}; }
      }
      grain clustered { seed = 99; }
      tone painterly;
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube bare_cube { at = (-20u, 0u, -2u); size = (6u, 6u, 6u); surface = skin.bare; }
        cube styled_cube { at = (-3u, 0u, -3u); size = (6u, 6u, 6u); surface = skin.styled; }
        cube occluder { at = (3u, 0u, -3u); size = (4u, 6u, 6u); surface = skin.armor; }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body {
    skeleton = R;
    skin = wolf;
  }
}`;

const compileStripes = (period: number, phase: bigint) =>
  compileSingle(painterlySource({ stripe: { period, phase } }));

const stripePixels = (period: number, phase: bigint): Uint8Array => {
  const result = compileStripes(period, phase);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products[0]!;
  assert.equal(product.kind, 'model');
  const texture = Object.values(product.model.textures)[0]!;
  return rasterBytes(texture.width, texture.height, texture.raster!);
};

const largePhase = 9007199254740993n;
const oddStripes = stripePixels(2, 1n);
assert.notDeepEqual(oddStripes, stripePixels(2, 0n));
assert.deepEqual(stripePixels(2, largePhase), oddStripes);
assert.deepEqual(stripePixels(2, -largePhase), oddStripes);
// An odd period distinguishes positive and negative residues.
assert.deepEqual(stripePixels(5, largePhase), stripePixels(5, 3n));
assert.deepEqual(stripePixels(5, -largePhase), stripePixels(5, 2n));

const zeroPeriod = compileStripes(0, largePhase);
assert.equal(zeroPeriod.ok, false);
assert.ok(zeroPeriod.diagnostics.some((d) => d.code === 'asset.texture.invalid-pattern'));

const withoutAo = compileSingle(painterlySource({ ao: false, stampProtect: true }));
const withAo = compileSingle(painterlySource({ ao: true, stampProtect: true }));
assert.equal(withoutAo.ok, true, withoutAo.ok ? '' : JSON.stringify(withoutAo.diagnostics));
assert.equal(withAo.ok, true, withAo.ok ? '' : JSON.stringify(withAo.diagnostics));

if (withAo.ok && withoutAo.ok) {
  const prodAo = withAo.products[0]!;
  const prodNoAo = withoutAo.products[0]!;
  assert.equal(prodAo.kind, 'model');
  assert.equal(prodNoAo.kind, 'model');
  if (prodAo.kind === 'model' && prodNoAo.kind === 'model') {
    const texAo = Object.values(prodAo.model.textures)[0]!;
    const texNoAo = Object.values(prodNoAo.model.textures)[0]!;
    const rgbaAo = rasterBytes(texAo.width, texAo.height, texAo.raster!);
    const rgbaNoAo = rasterBytes(texNoAo.width, texNoAo.height, texNoAo.raster!);

    // Telemetry separates bare grain-only chart (0 authored deltas) vs styled chart (>0 deltas & AO texels).
    const telemetry = prodAo.telemetry?.textures[texAo.id];
    assert.ok(telemetry);
    assert.equal(telemetry.tone, 'painterly');
    const bareTel = telemetry.charts.find((c) => c.id === 'bare')!;
    const styledTel = telemetry.charts.find((c) => c.id === 'styled')!;
    assert.equal(bareTel.authoredDeltaTexels, 0);
    assert.equal(bareTel.regionGrainModes.north, 'clustered');
    assert.ok(styledTel.authoredDeltaTexels > 0);
    assert.ok(styledTel.aoTexels > 0);
    assert.equal(styledTel.regionGrainModes.north, 'none');

    // Verify face west mirrored east (including top-right mirror of stripe_c + protected dot) & stamp stayed crisp (#a02020).
    const eastNode = prodAo.model.scene.nodes['body/root/styled_cube']!;
    assert.equal(eastNode.kind, 'cube');
    if (eastNode.kind === 'cube') {
      const eastUv = eastNode.faces.east.uv!;
      const westUv = eastNode.faces.west.uv!;
      assert.equal(pixelAt(rgbaNoAo, texNoAo.width, eastUv[0], eastUv[1]), '#a02020');
      assert.equal(pixelAt(rgbaNoAo, texNoAo.width, westUv[2] - 1, westUv[1]), '#a02020');

      // Lit target: contact AO lives only in ORM.R, so albedo is untouched and the occlusion map darkens.
      assert.equal(
        lumAt(rgbaAo, texAo.width, eastUv[0] + 2, eastUv[1] + 3),
        lumAt(rgbaNoAo, texNoAo.width, eastUv[0] + 2, eastUv[1] + 3),
      );
      const orm = texAo.pbr?.metallicRoughness;
      assert.ok(orm, 'AO forces an ORM map on lit textures');
      assert.ok(orm.rgba[((eastUv[1] + 3) * orm.width + eastUv[0] + 2) * 4]! < 255);
    }
  }
}

// Painterly tone is a lit-texture no-op (the engine shades faces); unlit (emissive) targets keep
// it: the north face top row gets the painterly highlight over the middle row.
const emissive = compileSingle(painterlySource({ ao: false, stampProtect: true, emissive: true }));
assert.equal(emissive.ok, true, emissive.ok ? '' : JSON.stringify(emissive.diagnostics));
if (emissive.ok && emissive.products[0]?.kind === 'model') {
  const tex = Object.values(emissive.products[0].model.textures)[0]!;
  const rgba = rasterBytes(tex.width, tex.height, tex.raster!);
  const node = emissive.products[0].model.scene.nodes['body/root/styled_cube']!;
  if (node.kind === 'cube') {
    const northUv = node.faces.north.uv!;
    assert.ok(
      lumAt(rgba, tex.width, northUv[0] + 2, northUv[1]) >
        lumAt(rgba, tex.width, northUv[0] + 2, northUv[1] + 2),
    );
  }
}

// Verify stamp protect = false allows painterly tone to shade stamped ramp texels (unlit target).
const unprotected = compileSingle(
  painterlySource({ ao: false, stampProtect: false, emissive: true }),
);
assert.equal(unprotected.ok, true);
if (unprotected.ok && unprotected.products[0]?.kind === 'model') {
  const tex = Object.values(unprotected.products[0].model.textures)[0]!;
  const rgba = rasterBytes(tex.width, tex.height, tex.raster!);
  const node = unprotected.products[0].model.scene.nodes['body/root/styled_cube']!;
  if (node.kind === 'cube') {
    const eastUv = node.faces.east.uv!;
    // Top row at (0,0) gets painterly upper step tone (#c03030) instead of flat midtone (#a02020).
    assert.equal(pixelAt(rgba, tex.width, eastUv[0], eastUv[1]), '#c03030');
  }
}

// Verify ancestor bone rotation moves occluder away from styled_cube so AO drops to 0.
const boneRotated = compileSingle(
  painterlySource({ ao: true, stampProtect: true }).replace(
    'cube occluder { at = (3u, 0u, -3u); size = (4u, 6u, 6u); surface = skin.armor; }',
    'bone swung { pivot = (0u, 0u, -10u); rotate = (0deg, 90deg, 0deg); cube occluder { at = (3u, 0u, -3u); size = (4u, 6u, 6u); surface = skin.armor; } }',
  ),
);
assert.equal(boneRotated.ok, true, boneRotated.ok ? '' : JSON.stringify(boneRotated.diagnostics));
if (boneRotated.ok && boneRotated.products[0]?.kind === 'model') {
  const tex = Object.values(boneRotated.products[0].model.textures)[0]!;
  const styledTel = boneRotated.products[0].telemetry?.textures[tex.id]?.charts.find(
    (c) => c.id === 'styled',
  );
  assert.equal(styledTel?.aoTexels, 0);
}

// Verify non-default-axis plane maps texels via its u_axis/v_axis/normal for model gradient and AO.
const planeBasisSource = `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } } }
  resource Skin : surface_contract {
    chart blk { layout = box; coverage = opaque; }
    chart fin { layout = flat; coverage = opaque; }
    material = opaque;
  }
  surface surf: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette {
        bg = #101010;
        coat = (#402010, #804020, #c06030);
        cream = (#705030, #b09060, #ffe0a0);
      }
      chart blk { layout = box; fill = coat; }
      chart fin { layout = flat;
        fill = coat;
        pattern gradient { from = cream; to = coat; axis = z; space = model; soft = 0.0; }
        pattern ao { strength = 0.9; radius = 2u; }
      }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube blk { at = (6u, 0u, 0u); size = (4u, 4u, 4u); surface = skin.blk; }
        plane fin { at = (10u, 0u, 0u); size = (4u, 4u); u_axis = (0u, 0u, 1u); v_axis = (0u, 1u, 0u); surface = skin.fin; }
      }
    }
  }
  settings { density = 16; forward = north; }
    skeleton = S;
    use body : Body { skeleton = R; skin = surf; }
}`;
const planeRes = compileSingle(planeBasisSource);
assert.equal(planeRes.ok, true, planeRes.ok ? '' : JSON.stringify(planeRes.diagnostics));
if (planeRes.ok && planeRes.products[0]?.kind === 'model') {
  const tex = Object.values(planeRes.products[0].model.textures)[0]!;
  const finTel = planeRes.products[0].telemetry?.textures[tex.id]?.charts.find(
    (c) => c.id === 'fin',
  )!;
  assert.ok(finTel.aoTexels > 0, 'touching cube must cast AO onto u_axis=Z plane');
  assert.ok(finTel.distinctRoles >= 2, 'model-Z gradient must paint both cream and coat roles');
  const finNode = planeRes.products[0].model.scene.nodes['body/root/fin']!;
  assert.equal(finNode.kind, 'plane');
  if (finNode.kind === 'plane') {
    const rgba = rasterBytes(tex.width, tex.height, tex.raster!);
    const uv = finNode.faces.front.uv!;
    assert.notEqual(
      pixelAt(rgba, tex.width, uv[0], uv[1]),
      pixelAt(rgba, tex.width, uv[2] - 1, uv[1]),
    );
  }
}

// Verify texture density and render_mode contracts & emissive compilation.
const withHeader = (header: string): string =>
  planeBasisSource.replace('texture tex {', `texture tex {\n      ${header}`);

const badDensity = compileSingle(withHeader('density = 3;'));
assert.equal(badDensity.ok, false);
assert.ok(
  badDensity.diagnostics.some(
    (d) =>
      d.code === 'asset.texture.invalid-density' ||
      d.message.includes('asset.texture.invalid-density'),
  ),
);

const badRenderMode = compileSingle(withHeader('render_mode = neon;'));
assert.equal(badRenderMode.ok, false);
assert.ok(
  badRenderMode.diagnostics.some(
    (d) =>
      d.code === 'asset.texture.invalid-render-mode' ||
      d.message.includes('asset.texture.invalid-render-mode'),
  ),
);

const emissiveTex = compileSingle(withHeader('density = 2; render_mode = emissive;'));
assert.equal(emissiveTex.ok, true, emissiveTex.ok ? '' : JSON.stringify(emissiveTex.diagnostics));
if (emissiveTex.ok && emissiveTex.products[0]?.kind === 'model') {
  const tex = Object.values(emissiveTex.products[0].model.textures)[0]!;
  assert.equal(tex.renderMode, 'emissive');
}

// Verify mirror = true bakes mirrored face UVs when density > 1 disables boxUv.
const unmirroredDense = compileSingle(withHeader('density = 2;'));
const mirroredDense = compileSingle(
  withHeader('density = 2;').replace(
    'cube blk { at = (6u, 0u, 0u); size = (4u, 4u, 4u); surface = skin.blk; }',
    'cube blk { at = (6u, 0u, 0u); size = (4u, 4u, 4u); mirror = true; surface = skin.blk; }',
  ),
);
assert.equal(unmirroredDense.ok, true);
assert.equal(mirroredDense.ok, true);
if (
  unmirroredDense.ok &&
  mirroredDense.ok &&
  unmirroredDense.products[0]?.kind === 'model' &&
  mirroredDense.products[0]?.kind === 'model'
) {
  const rawNode = unmirroredDense.products[0].model.scene.nodes['body/root/blk']!;
  const mirNode = mirroredDense.products[0].model.scene.nodes['body/root/blk']!;
  assert.equal(rawNode.kind, 'cube');
  assert.equal(mirNode.kind, 'cube');
  if (rawNode.kind === 'cube' && mirNode.kind === 'cube') {
    assert.equal(mirNode.boxUv, false);
    assert.equal(mirNode.mirror, false);
    assert.ok(mirNode.faces.north.uv![0] > mirNode.faces.north.uv![2]);
    assert.deepEqual(mirNode.faces.east.uv, [
      rawNode.faces.west.uv![2],
      rawNode.faces.west.uv![1],
      rawNode.faces.west.uv![0],
      rawNode.faces.west.uv![3],
    ]);
    assert.deepEqual(mirNode.faces.west.uv, [
      rawNode.faces.east.uv![2],
      rawNode.faces.east.uv![1],
      rawNode.faces.east.uv![0],
      rawNode.faces.east.uv![3],
    ]);
  }
}

for (const [properties, expectedCode, invalidToken] of [
  ['to = coat;', 'asset.texture.missing-property'],
  ['axis = y;', 'asset.texture.missing-property'],
  ['from = cream;', 'asset.texture.missing-property'],
  ['to = coat; axis = sideways;', 'asset.texture.invalid-pattern', 'sideways'],
] as const) {
  const pattern = `pattern gradient { ${properties} }`;
  const source = painterlySource().replace(/pattern gradient \{[^}]*\}/, pattern);
  const result = compileSingle(source);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.diagnostics.map(({ code, location }) => {
      const span = location?.span;
      assert.ok(span);
      return [code, source.slice(span.start.offset, span.end.offset)];
    }),
    [[expectedCode, invalidToken ?? pattern]],
  );
}

const resolved = (source: string) => {
  const result = compileSingle(source);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products[0]!;
  assert.equal(product.kind, 'model');
  const tex = Object.values(product.model.textures)[0]!;
  const node = product.model.scene.nodes['body/root/bare_cube']!;
  assert.equal(node.kind, 'cube');
  const [x, y] = node.faces.north.uv!;
  const pixels = rasterBytes(tex.width, tex.height, tex.raster!);
  return {
    pixels,
    normal: tex.pbr?.normal?.rgba,
    orm: tex.pbr?.metallicRoughness?.rgba,
    face: Array.from({ length: 6 }, (_, j) =>
      Array.from({ length: 6 }, (_, i) => pixelAt(pixels, tex.width, x + i, y + j)),
    ),
    area: product.telemetry?.textures[tex.id]?.charts.find((c) => c.id === 'bare')?.tonalArea,
  };
};

const marked = painterlySource({ ao: true });
const repeat = resolved(marked);
assert.ok(repeat.normal && repeat.orm);
assert.deepEqual(repeat, resolved(marked));
assert.deepEqual(repeat, resolved(marked.replace('tone painterly;', '')));
const clean = marked
  .replace('grain clustered { seed = 99; }', '')
  .replace('grain = soft;', 'grain = none;');
const plain = resolved(clean);
assert.equal(plain.area, 0);
assert.equal(plain.normal, undefined);
assert.deepEqual(new Set(plain.face.flat()), new Set(['#804020']));
const facePattern = (pattern: string) =>
  resolved(clean.replace('fill = coat;', 'fill = coat; ' + pattern)).face;
const rim = facePattern('pattern edge { mode = both; strength = 0.55; }');
assert.equal(new Set(rim[0]).size, 1);
assert.equal(new Set(rim[5]).size, 1);
assert.notEqual(rim[0]![0], rim[5]![0]);
for (const stop of ['light', 'shadow']) {
  const rows = facePattern('pattern gradient { to = fill.' + stop + '; axis = u; soft = 0.35; }');
  for (const row of rows) assert.deepEqual(row, rows[0]);
  assert.equal(new Set(rows[0]).size, 3);
  assert.equal(rows[0]![0], '#804020');
  assert.equal(rows[0]![5], stop === 'light' ? '#c06030' : '#402010');
}

const wolfMaps = () => {
  const [wolf] = compileActors({ stride: quadrupedSource('stride', 'quadruped', 'CanineBody') });
  const coat = Object.values(wolf!.model.textures)[0]!;
  assert.ok(coat.pbr?.normal, 'wolf_coat finishes synthesize shared normal relief');
  assert.ok(
    wolf!.telemetry?.textures[coat.id]?.charts.some((chart) => chart.authoredDeltaTexels > 0),
  );
  return rasterBytes(coat.width, coat.height, coat.raster!);
};
assert.deepEqual(wolfMaps(), wolfMaps());
