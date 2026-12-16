import { withStyleSources } from './styleSources';
import { freeze } from '../../../immutable';
import type { AssetId, TextureAsset } from '../../../model';
import { sealCanonicalTextureRaster, type TextureRaster } from '../../../model/texture';
import { sha256Digest } from '../../../provenance/digest';
import { TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { encodeCanonicalPngSummary } from '../../../textures/textureRecipe/png';
import { rasterizeTextureSpec } from '../../../textures/textureRecipe/raster';
import type { SourceSpan } from '../../../project/source/contract';
import type { TypedSurface, TypedSurfaceContract } from './contract';
import { composeTextureCharts } from './texture/compose';
import type { TextureSceneContext } from './texture/raster';
import type { AssetTextureIssue, AssetTexturePlan, AssetTextureUsage } from './texture/contract';
import { prepareTexture, type PreparedTexture } from './texture/prepare';
import {
  createTextureReporter,
  expressionContextFor,
  surfacePayload,
  type TextureReporter,
} from './texture/report';

const textureIdFor = (key: string, name: string): string => {
  const digest = sha256Digest(key).slice(7, 19);
  return (name.length > 0 ? name : 'surface') + '_' + digest;
};

const symbolCopy = (surface: TypedSurface): TypedSurface['symbol'] =>
  freeze({
    modulePath: surface.symbol.modulePath,
    name: surface.symbol.name,
    kind: surface.symbol.kind,
    key: surface.symbol.key,
  });

const validUsage = (usage: AssetTextureUsage): boolean => {
  if (
    usage === null ||
    typeof usage !== 'object' ||
    typeof usage.path !== 'string' ||
    typeof usage.chart !== 'string' ||
    usage.span === undefined ||
    usage.shape === null ||
    typeof usage.shape !== 'object'
  )
    return false;
  if (usage.shape.kind !== 'box' && usage.shape.kind !== 'flat') return false;
  const values = usage.shape.size;
  if (!Array.isArray(values)) return false;
  return (
    ((usage.shape.kind === 'box' && values.length === 3) ||
      (usage.shape.kind === 'flat' && values.length === 2)) &&
    values.every(
      (value) => Number.isSafeInteger(value) && value > 0 && value <= TEXTURE_MAX_RESOLUTION,
    )
  );
};

const validateUsages = (
  usages: readonly AssetTextureUsage[],
  contract: TypedSurfaceContract,
  report: TextureReporter,
): boolean => {
  let valid = true;
  const known = new Set(Object.keys(contract.charts));
  for (const usage of usages) {
    if (!validUsage(usage)) {
      report.report(
        contract.span,
        'asset.texture.invalid-usage',
        'Texture geometry usage is malformed.',
      );
      valid = false;
    } else if (!known.has(usage.chart)) {
      report.issue(
        usage.path,
        usage.span,
        'asset.texture.unknown-chart',
        'Texture geometry usage names a chart outside the surface contract.',
      );
      valid = false;
    }
  }
  return valid;
};

const validateSurfaceBinding = (
  surface: TypedSurface,
  contract: TypedSurfaceContract,
  owner: SourceSpan,
  report: TextureReporter,
): boolean => {
  if (
    surface === null ||
    typeof surface !== 'object' ||
    contract === null ||
    typeof contract !== 'object' ||
    surface.contract.key !== contract.symbol.key
  ) {
    report.report(
      owner,
      'asset.texture.contract-mismatch',
      'Texture surface and contract identities must match.',
    );
    return false;
  }
  if (surface.material !== contract.material) {
    report.report(
      surface.span,
      'asset.texture.material-mismatch',
      'Texture surface material must match its surface contract.',
    );
    return false;
  }
  return true;
};

export const textureOperations = freeze({
  rasterizeTextureSpec,
  encodeCanonicalPngSummary,
});

const buildTextureAsset = (
  surface: TypedSurface,
  textureId: string,
  operations: typeof textureOperations,
  prepared: PreparedTexture,
  composed: NonNullable<ReturnType<typeof composeTextureCharts>>,
): TextureAsset => {
  const { width, height } = prepared;
  const rasterSpec: TextureRaster = sealCanonicalTextureRaster({
    background: prepared.background,
    backgroundAlpha: prepared.backgroundAlpha,
    canvasDetails: composed.details,
    alphaMasks: composed.masks,
  });
  const raster = operations.rasterizeTextureSpec(width, height, rasterSpec);
  const { byteLength, contentHash } = operations.encodeCanonicalPngSummary(raster);
  const surfaceRoles = prepared.charts
    .filter((chart): chart is typeof chart & { readonly surfaceRole: string } =>
      Boolean(chart.surfaceRole),
    )
    .map((chart) =>
      freeze({
        rect: freeze([chart.origin[0], chart.origin[1], chart.abiWidth, chart.abiHeight] as const),
        role: chart.surfaceRole,
      }),
    );
  return freeze({
    id: textureId as AssetId,
    name: surface.symbol.name,
    width,
    height,
    source: freeze({
      bucket: 'inline',
      key: textureId + '.png',
      contentType: 'image/png',
      contentHash,
      byteLength,
    }),
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: prepared.renderMode,
    renderSides: surface.material === 'double' ? 'double' : 'auto',
    ...(surfaceRoles.length > 0 ? { surfaceRoles: freeze(surfaceRoles) } : {}),
    ...(prepared.defaultSurfaceRole !== undefined
      ? { defaultSurfaceRole: prepared.defaultSurfaceRole }
      : {}),
    ...(composed.pbr ? { pbr: composed.pbr } : {}),
    raster: rasterSpec,
  });
};

type Atlas = readonly [number, number];

export interface SurfaceLayout {
  readonly width: number;
  readonly height: number;
  readonly declaredAtlas: Atlas | null;
  readonly autoPacked: boolean;
  readonly materialize: (
    target: Atlas | null,
    operations: typeof textureOperations,
  ) => AssetTexturePlan | null;
}

const withTextureDiagnostics = <T>(report: TextureReporter, run: () => T | null): T | null => {
  try {
    return run();
  } catch (error) {
    if (report.sinkFailed) throw error;
    if (!report.bad) {
      report.report(
        report.owner,
        'asset.texture.invalid',
        'Texture payload is malformed or exceeds the bounded materialization budget.',
      );
    }
    return null;
  }
};

const composeSurfacePlan = (
  surface: TypedSurface,
  prepared: PreparedTexture,
  context: NonNullable<ReturnType<typeof expressionContextFor>>,
  report: TextureReporter,
  scene: TextureSceneContext | undefined,
  paintUses: ReadonlyMap<string, number>,
  operations: typeof textureOperations,
): AssetTexturePlan | null => {
  const textureId = textureIdFor(surface.symbol.key, surface.symbol.name);
  const composed = composeTextureCharts(
    prepared,
    context,
    textureId,
    report,
    surface.symbol.key,
    scene,
    paintUses,
  );
  if (composed === null) return null;
  const width = prepared.width;
  const height = prepared.height;
  if (width <= 0 || height <= 0 || report.bad) return null;
  const texture = buildTextureAsset(surface, textureId, operations, prepared, composed);
  const telemetry = freeze({
    textureId: texture.id,
    tone: prepared.tone,
    defaultGrain: prepared.grain.algorithm,
    charts: composed.chartTelemetry,
  });
  return freeze({
    surfaceSymbol: symbolCopy(surface),
    texture,
    charts: composed.charts,
    telemetry,
  });
};

const createSurfaceLayout = (
  paintUses: Map<string, number>,
  prepare: (target?: Atlas) => PreparedTexture | null,
  report: TextureReporter,
  compose: (
    prepared: PreparedTexture,
    operations: typeof textureOperations,
  ) => AssetTexturePlan | null,
): SurfaceLayout | null => {
  const initial = prepare();
  if (initial === null) return null;
  // Count each declaration once, even when materialization repacks a larger atlas.
  for (const { paintKey } of initial.charts)
    paintUses.set(paintKey, (paintUses.get(paintKey) ?? 0) + 1);
  const { width, height, declaredAtlas, autoPacked } = initial;
  return {
    width,
    height,
    declaredAtlas,
    autoPacked,
    materialize: (target, operations) =>
      withTextureDiagnostics(report, () => {
        // A larger bin can change chart placement. Repack before deriving UVs and pixels.
        const resized = target !== null && (target[0] !== width || target[1] !== height);
        const prepared = resized ? prepare(target) : initial;
        return prepared === null ? null : compose(prepared, operations);
      }),
  };
};

/** Defer composition until the binding has chosen the common atlas dimensions. */
export const layoutAssetTexture = (
  surface: TypedSurface,
  contract: TypedSurfaceContract,
  usages: readonly AssetTextureUsage[],
  path: string,
  issue: AssetTextureIssue,
  scene?: TextureSceneContext,
  paintUses = new Map<string, number>(),
): SurfaceLayout | null => {
  const owner = surface?.span ?? contract?.span;
  const report = createTextureReporter(
    path,
    owner,
    withStyleSources(surface?.textureSource, issue),
  );
  return withTextureDiagnostics(report, () => {
    if (!validateSurfaceBinding(surface, contract, owner, report)) return null;
    if (!Array.isArray(usages) || !validateUsages(usages, contract, report)) return null;
    const payload = surfacePayload(surface, report);
    if (payload === null) return null;
    const context = expressionContextFor(surface, path, report);
    if (context === null) return null;
    const prepare = (target?: Atlas) =>
      prepareTexture(
        payload,
        context,
        contract,
        usages,
        report,
        surface.materialProperties,
        target,
      );
    return createSurfaceLayout(paintUses, prepare, report, (prepared, operations) =>
      composeSurfacePlan(surface, prepared, context, report, scene, paintUses, operations),
    );
  });
};
