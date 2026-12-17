import assert from 'node:assert/strict';

import type {
  ProgramTextureChart,
  ProgramTextureDecl,
  ProgramTextureGrain,
  ProgramTexturePalette,
  ProgramTextureStampDecl,
} from '../../../src/project/program/syntax/contract';
import type { SourceSpan } from '../../../src/project/source/contract';
import type { AssetTextureIssue } from '../../../src/compiler/program/asset/texture/contract';
import { rasterizeCanonicalTexture } from '../../../src/textures/textureRecipe/raster';
import {
  chartAbi,
  name,
  number,
  property,
  sourceAndContract,
  span,
  texture as baseTexture,
  usage,
  vector,
} from './chartfixture';
import { materializeAssetTexturePlan } from './texturefixture';

const texture = (
  width: number,
  height: number,
  seed = 7n,
  mask: 'hole' | 'rows' | 'outside' | null = null,
): ProgramTextureDecl => {
  const base = baseTexture(width, height, number(seed));
  if (mask === null) return base;
  const rect = (
    id: string,
    x: number,
    y: number,
    w: number,
    h: number,
    mode: 'add' | 'subtract' = 'add',
  ) => ({
    id,
    shape: { kind: 'rect' as const, x, y, width: w, height: h },
    mode,
    mirror: 'none' as const,
    count: 1,
    step: [0, 0] as const,
  });
  const shapes =
    mask === 'hole'
      ? [rect('base', 0, 0, 4, 4), rect('hole', 1, 1, 1, 1, 'subtract')]
      : mask === 'rows'
        ? [rect('top', 0, 0, 4, 1), rect('bottom', 0, 2, 4, 1)]
        : [rect('outside', 4, 4, 1, 1)];
  return Object.freeze({
    ...base,
    statements: Object.freeze(
      base.statements.map((stmt) =>
        stmt.kind === 'chart'
          ? Object.freeze({
              ...stmt,
              statements: Object.freeze([
                ...stmt.statements,
                {
                  kind: 'mask' as const,
                  source: { kind: 'inline' as const, shapes },
                  span: span(),
                },
              ]),
            })
          : stmt,
      ),
    ),
  });
};

const build = (source: ProgramTextureDecl, width: number, height: number) => {
  const { typedSurface, typedContract } = sourceAndContract(width, height, source);
  const diagnostics: Array<{
    readonly code: string;
    readonly span: SourceSpan;
  }> = [];
  const issue: AssetTextureIssue = (_path, owner, code) => diagnostics.push({ code, span: owner });
  const plan = materializeAssetTexturePlan(
    typedSurface,
    typedContract,
    [usage(width, height)],
    'root.ashfox',
    issue,
  );
  return { plan, diagnostics };
};

// Protection preserves local color but never overrides authoritative binary coverage.
{
  const base = texture(4, 4, 7n, 'hole');
  const chart = base.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const stamp: ProgramTextureStampDecl = {
    kind: 'stamp-decl',
    id: 'eye',
    source: {
      kind: 'inline',
      width: 2,
      height: 2,
      layers: [
        {
          primitive: {
            id: 'accent',
            shape: { kind: 'rect', x: 0, y: 0, width: 2, height: 2 },
            count: 1,
            step: [0, 0],
            mirror: 'none',
            mode: 'add',
          },
          fill: { kind: 'name', value: 'accent', span: span() },
        },
      ],
    } as const,
    span: span(),
  };
  const marked: ProgramTextureDecl = {
    ...base,
    statements: [
      ...base.statements.filter((entry) => entry !== chart),
      stamp,
      {
        ...chart,
        statements: [
          ...chart.statements,
          {
            kind: 'stamp',
            id: 'eye',
            properties: [
              property('anchor', name('center')),
              property('offset', vector([number(0n, 1n, 'texel'), number(0n, 1n, 'texel')])),
              property('protect', number(1n, 1n, 'texel')),
            ],
            span: span(),
          },
        ],
      },
    ],
  };
  const result = build(marked, 4, 4);
  assert.ok(result.plan, JSON.stringify(result.diagnostics));
  const raster = result.plan.texture.raster!;
  const image = rasterizeCanonicalTexture(4, 4, {
    background: raster.background,
    backgroundAlpha: raster.backgroundAlpha,
    canvasDetails: raster.canvasDetails,
    alphaMasks: raster.alphaMasks ?? [],
  });
  assert.equal(
    image.rgba.at(5 * 4 + 3),
    0,
    'coverage removes even a protected painted stamp pixel',
  );
  assert.equal(image.rgba.at(6 * 4 + 3), 255, 'other stamp pixels stay opaque');
  assert.equal(image.rgba.at(0), 143, 'protected margin retains original fill red channel');
}

{
  const source = texture(16, 16);
  const first = build(source, 16, 16).plan;
  const second = build(source, 16, 16).plan;
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.texture.source.contentHash, second.texture.source.contentHash);
  assert.equal(first.texture.source.byteLength, second.texture.source.byteLength);
  assert.deepEqual(first.texture.raster, second.texture.raster);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.texture));
  assert.ok(Object.isFrozen(first.charts));

  const palette = source.statements.find(
    (entry): entry is ProgramTexturePalette => entry.kind === 'palette',
  )!;
  const reordered = Object.freeze({
    ...source,
    statements: Object.freeze(
      source.statements.map((entry) =>
        entry === palette
          ? Object.freeze({
              ...palette,
              properties: Object.freeze([...palette.properties].reverse()),
            })
          : entry,
      ),
    ),
  });
  const reorderedPlan = build(reordered, 16, 16).plan;
  assert.ok(reorderedPlan);
  assert.equal(first.texture.source.contentHash, reorderedPlan.texture.source.contentHash);
}

{
  const stamp: ProgramTextureStampDecl = Object.freeze({
    kind: 'stamp-decl',
    id: 'eye',
    source: {
      kind: 'inline',
      width: 1,
      height: 1,
      layers: [
        {
          primitive: {
            id: 'accent',
            shape: { kind: 'rect', x: 0, y: 0, width: 1, height: 1 },
            count: 1,
            step: [0, 0],
            mirror: 'none',
            mode: 'add',
          },
          fill: { kind: 'name', value: 'accent', span: span() },
        },
      ],
    } as const,
    span: span(),
  });
  const base = texture(16, 16, 7n);
  const chart = base.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const grain = base.statements.find(
    (entry): entry is ProgramTextureGrain => entry.kind === 'grain',
  )!;
  const stamped: ProgramTextureDecl = Object.freeze({
    ...base,
    statements: Object.freeze([
      ...base.statements.filter((entry) => entry !== chart && entry !== grain),
      stamp,
      Object.freeze({
        ...chart,
        statements: Object.freeze([
          ...chart.statements,
          Object.freeze({
            kind: 'stamp' as const,
            id: 'eye',
            properties: Object.freeze([
              property('at', vector([number(1n, 1n, 'texel'), number(1n, 1n, 'texel')])),
            ]),
            span: span(),
          }),
        ]),
      }),
      grain,
    ]),
  });
  const altered = build(texture(16, 16, 19n), 16, 16).plan;
  const fixed = build(stamped, 16, 16).plan;
  assert.ok(altered && fixed);
  assert.notEqual(altered.texture.source.contentHash, fixed.texture.source.contentHash);
  const fixedRaster = fixed.texture.raster!;
  const fixedPixels = rasterizeCanonicalTexture(fixed.texture.width, fixed.texture.height, {
    background: fixedRaster.background,
    backgroundAlpha: fixedRaster.backgroundAlpha,
    canvasDetails: fixedRaster.canvasDetails,
    alphaMasks: fixedRaster.alphaMasks ?? [],
  });
  const eye = (1 * 16 + 1) * 4;
  assert.deepEqual(
    [fixedPixels.rgba.at(eye), fixedPixels.rgba.at(eye + 1), fixedPixels.rgba.at(eye + 2)],
    [228, 59, 68],
  );
}

{
  const source = texture(4, 4, 7n, 'rows');
  const result = build(source, 4, 4);
  assert.ok(result.plan);
  const raster = result.plan.texture.raster;
  assert.ok(raster);
  assert.equal(raster.alphaMasks?.length, 1);
  assert.equal(raster.alphaMasks?.[0]?.bits, '1111000011110000');
  const invalid = build(texture(4, 4, 7n, 'outside'), 4, 4);
  assert.equal(invalid.plan, null);
  assert.ok(invalid.diagnostics.some((entry) => entry.code === 'asset.texture.invalid-mask'));
}

{
  const invalidOrigin = texture(4, 4);
  const chart = invalidOrigin.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const malformed: ProgramTextureDecl = Object.freeze({
    ...invalidOrigin,
    statements: Object.freeze(
      invalidOrigin.statements.map((entry) =>
        entry === chart
          ? Object.freeze({
              ...chart,
              statements: Object.freeze(
                chart.statements.map((child) =>
                  child.kind === 'property' && child.name === 'at'
                    ? property('at', vector([number(4n, 1n, 'texel'), number(4n, 1n, 'texel')]))
                    : child,
                ),
              ),
            })
          : entry,
      ),
    ),
  });
  const result = build(malformed, 4, 4);
  assert.equal(result.plan, null);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'asset.texture.out-of-bounds'));
}

{
  const result = build(texture(4097, 4), 4097, 4);
  assert.equal(result.plan, null);
  assert.ok(
    result.diagnostics.some(
      (entry) =>
        entry.code === 'asset.texture.invalid-usage' ||
        entry.code === 'asset.texture.invalid-contract',
    ),
  );
}
