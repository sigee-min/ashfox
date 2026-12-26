import { compareText, declFailure } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import type { AssetId, TextureAsset } from '../../../model';
import { sealCanonicalTextureRaster } from '../../../model/texture';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type {
  ProgramProperty,
  ProgramTextureDecl,
  ProgramTextureGrain,
  ProgramTexturePalette,
  ProgramTextureStampDecl,
} from '../../../project/program/syntax/contract';
import { NEUTRAL_GRAIN } from '../../../project/program/syntax/contract';
import { modelSchemas } from '../../../project/program/syntax/modelSchema';
import type { SourceSpan } from '../../../project/source/contract';
import { docsHint } from '../../../project/source/suggest';
import { sha256Digest } from '../../../provenance/digest';
import { TEXTURE_MAX_RESOLUTION } from '../../../textures/limits';
import { encodeCanonicalPngSummary } from '../../../textures/textureRecipe/png';
import { rasterizeTextureSpec } from '../../../textures/textureRecipe/raster';
import { groupBy } from '../../rasterKernel';
import {
  ASSET_BUDGET,
  compareDiagnostics,
  withStyleSources,
  type AssetIssue,
  type InstantiatedAssetIr,
  type InstantiatedSurfaceBinding,
  type TypedAssetHir,
  type TypedSurface,
  type TypedSurfaceContract,
} from './ir';
import {
  createTextureExpressionContext,
  createTextureReporter,
  lowerInlinePaint,
  properties,
  readEnumOption,
  readInteger,
  readPalette,
  readRole,
  readTexelVector,
  surfacePayload,
  type TextureExpressionContext,
  type TextureReporter,
} from './textureBinding';
import { identOption, packChartRects, prepareCharts } from './textureCharts';
import { composeTextureCharts, type PreparedChart, type PreparedTexture } from './textureCompose';
import { DEFAULT_CHART_PBR, readPbrProperties } from './texturePbr';
import { prepareStamps, type AssetTexturePlan, type TextureSceneContext } from './textureRaster';
import { buildTextureSceneContext } from './textureScene';
import { collectGeometryUsages, compareUsage, type CollectedUsage } from './textureUsage';

// ── Texture header & preparation ─────────────────────────────────────────────────────────────

const TEXTURE_PROPERTY_KEYS = Object.keys(modelSchemas.texture.fields);

const readAllowedInt = <T extends number>(
  top: ReadonlyMap<string, ProgramProperty>,
  key: string,
  context: TextureExpressionContext,
  allowed: readonly T[],
  fallback: bigint | undefined,
  code: string,
  msg: string,
): T | null => {
  const prop = top.get(key);
  const val = prop === undefined ? fallback : readInteger(prop.value, context, 'plain', prop.span);
  return val !== undefined && val !== null && allowed.some((a) => BigInt(a) === val)
    ? (Number(val) as T)
    : context.report.fail(prop!.value.span, code, msg);
};

const readTextureMode = (
  top: ReadonlyMap<string, ProgramProperty>,
  context: TextureExpressionContext,
): Pick<PreparedTexture, 'renderMode' | 'emissionOnly'> | null => {
  const only = top.get('emission_only');
  if (only) {
    const gain = readInteger(only.value, context, 'plain', only.span);
    if (gain === null) return null;
    if (top.has('render_mode') || gain <= 0n || !Number.isSafeInteger(Number(gain)))
      return context.report.fail(
        only.span,
        'asset.texture.invalid-render-mode',
        'emission_only requires a positive integer gain and replaces render_mode.',
      );
    return { renderMode: 'emissive', emissionOnly: Number(gain) };
  }
  const modes = modelSchemas.texture.fields.render_mode.type.values;
  const renderMode = readEnumOption(
    top.get('render_mode'),
    modes,
    'default',
    `Texture render_mode must be one of ${modes.join(', ')}.`,
    context.report,
    'asset.texture.invalid-render-mode',
    docsHint('surface'),
  );
  return renderMode && { renderMode };
};

const prepareTexture = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  contract: TypedSurfaceContract,
  usages: readonly CollectedUsage[],
  materialProperties?: readonly ProgramProperty[],
): PreparedTexture | null => {
  const { report } = context;
  const topProps: ProgramProperty[] = [];
  const palettes: ProgramTexturePalette[] = [];
  const grains: ProgramTextureGrain[] = [];
  const tones: Extract<ProgramTextureDecl['statements'][number], { kind: 'tone' }>[] = [];
  const stampDecls: ProgramTextureStampDecl[] = [];
  for (const s of payload.statements) {
    switch (s.kind) {
      case 'property':
        topProps.push(s);
        break;
      case 'palette':
        palettes.push(s);
        break;
      case 'grain':
        grains.push(s);
        break;
      case 'tone':
        tones.push(s);
        break;
      case 'stamp-decl':
        stampDecls.push(s);
        break;
      case 'chart':
        break;
      default:
        report.report(
          payload.span,
          'asset.texture.invalid-statement',
          'Texture contains an unsupported top-level statement.',
        );
    }
  }
  if (report.bad) return null;
  const materialPbr = materialProperties?.length
    ? readPbrProperties(
        new Map(materialProperties.map((p) => [p.name, p])),
        DEFAULT_CHART_PBR,
        context,
      )
    : DEFAULT_CHART_PBR;
  if (materialPbr === null) return null;
  const top = properties(topProps, TEXTURE_PROPERTY_KEYS, payload.span, report);
  if (top === null) return null;
  const [background, alpha] = [top.get('background'), top.get('background_alpha')];
  if (!background || !alpha)
    return report.fail(
      payload.span,
      'asset.texture.missing-property',
      'Texture requires background and background_alpha properties.',
    );
  let explicitAtlas: readonly [number, number] | null = null;
  const atlasProp = top.get('atlas');
  if (atlasProp !== undefined) {
    const val = readTexelVector(atlasProp.value, context, 2, atlasProp.span);
    if (val === null || val.some((n) => n <= 0 || n > TEXTURE_MAX_RESOLUTION))
      return report.fail(
        atlasProp.value.span,
        'asset.texture.invalid-atlas',
        `Texture atlas width and height must each be from 1 to ${TEXTURE_MAX_RESOLUTION} texels.`,
      );
    explicitAtlas = [val[0]!, val[1]!] as const;
  }
  const backgroundAlpha = readAllowedInt(
    top,
    'background_alpha',
    context,
    [0, 255] as const,
    undefined,
    'asset.texture.invalid-alpha',
    'Texture background alpha must be exactly zero or 255.',
  );
  const density = readAllowedInt(
    top,
    'density',
    context,
    [1, 2, 4] as const,
    1n,
    'asset.texture.invalid-density',
    'Texture density must be 1, 2, or 4.',
  );
  const mode = readTextureMode(top, context);
  const defaultPbr = readPbrProperties(top, materialPbr, context);
  const defaultSurfaceRole = identOption(
    top.get('surface_role'),
    'asset.texture.invalid-surface-role',
    'A surface_role must be an identifier.',
    report,
    true,
  );
  if ([backgroundAlpha, density, mode, defaultPbr, defaultSurfaceRole].includes(null)) return null;
  if (palettes.length !== 1)
    return report.fail(
      payload.span,
      'asset.texture.palette-count',
      'Texture requires exactly one palette block.',
    );
  if (grains.length > 1)
    return report.fail(
      grains[1]!.span,
      'asset.texture.grain-count',
      'Texture may declare at most one grain block.',
    );
  const grain = grains[0] ?? { recipe: NEUTRAL_GRAIN, seed: null, span: payload.span };
  if (grain.seed !== null && grain.seed.name !== 'seed')
    return report.fail(
      grain.seed.span,
      'asset.texture.invalid-grain',
      'Grain accepts only the seed property.',
    );
  if (tones.length > 1)
    return report.fail(
      tones[1]!.span,
      'asset.texture.duplicate-tone',
      'Texture may declare tone only once.',
    );
  const palette = readPalette(palettes[0]!, context);
  if (!palette) return null;
  const bgRole = readRole(background.value, palette, false, report, background.span);
  const stamps = bgRole ? prepareStamps(stampDecls, palette, report) : null;
  if (!bgRole || !stamps) return null;
  const inline = lowerInlinePaint(payload, palette, context);
  const surfaceRoleField =
    defaultSurfaceRole !== undefined ? { defaultSurfaceRole: defaultSurfaceRole! } : {};
  const layout = prepareCharts(inline.payload, contract, explicitAtlas, usages, {
    density: density!,
    context,
    palette: inline.palette,
    defaultPbr: defaultPbr!,
    ...surfaceRoleField,
  });
  if (layout === null || report.bad) return null;
  return {
    width: layout.atlas[0],
    height: layout.atlas[1],
    declaredAtlas: explicitAtlas,
    autoPacked: layout.charts.every((c) => c.autoPacked),
    density: density!,
    ...mode!,
    background: bgRole.role.kind === 'ramp' ? bgRole.role.base : bgRole.role.color,
    backgroundAlpha: backgroundAlpha!,
    palette: inline.palette,
    stamps,
    charts: layout.charts,
    grain,
    tone: tones[0]?.mode ?? ('none' as const),
    defaultPbr: defaultPbr!,
    ...surfaceRoleField,
  };
};

// ── Diagnostic sink & surface materialization ────────────────────────────────────────────────

interface PreparedSurface {
  readonly bindingSpan: SourceSpan;
  readonly surface: TypedSurface;
  readonly path: string;
  readonly payload: ProgramTextureDecl;
  readonly context: TextureExpressionContext;
  readonly prepared: PreparedTexture;
}

const createPlanIssue = (diagnostics: AssetDiagnostic[]): AssetIssue => {
  const seen = new Set<string>();
  return (path, span, code, message, hint, details) => {
    const key = `${path}\u0000${span.start.offset}\u0000${span.end.offset}\u0000${code}\u0000${message}`;
    if (seen.has(key) || diagnostics.length >= ASSET_BUDGET.diagnostics) return;
    seen.add(key);
    diagnostics.push({
      ...declFailure(code, message, span, details),
      path,
      ...(hint !== undefined ? { hint } : {}),
    });
  };
};

const runMaterialization = <T>(
  path: string,
  span: SourceSpan,
  diagnostics: readonly AssetDiagnostic[],
  issue: AssetIssue,
  run: () => T | null,
): T | null => {
  const before = diagnostics.length;
  const result = run();
  if (result === null && diagnostics.length === before)
    issue(
      path,
      span,
      'asset.texture.materialization',
      'Selected surface texture could not be materialized.',
    );
  return result;
};

const withTextureDiagnostics = <T>(report: TextureReporter, run: () => T | null): T | null => {
  try {
    return run();
  } catch (error) {
    if (report.sinkFailed) throw error;
    if (!report.bad)
      report.report(
        report.owner,
        'asset.texture.invalid',
        'Texture payload is malformed or exceeds the bounded materialization budget.',
      );
    return null;
  }
};

const prepareSurface = (
  binding: InstantiatedSurfaceBinding,
  surface: TypedSurface,
  contract: TypedSurfaceContract,
  path: string,
  usages: readonly CollectedUsage[],
  paintUses: Map<string, number>,
  issue: AssetIssue,
): PreparedSurface | null => {
  const report = createTextureReporter(
    path,
    surface.span ?? contract.span,
    withStyleSources(surface.textureSource, issue),
  );
  return withTextureDiagnostics(report, () => {
    if (surface.material !== contract.material)
      return report.fail(
        surface.span,
        'asset.texture.material-mismatch',
        'Texture surface material must match its surface contract.',
      );
    let validUsages = true;
    for (const usage of usages)
      if (!Object.hasOwn(contract.charts, usage.chart)) {
        report.issue(
          usage.path,
          usage.span,
          'asset.texture.unknown-chart',
          'Texture geometry usage names a chart outside the surface contract.',
        );
        validUsages = false;
      }
    if (!validUsages) return null;
    const payload = surfacePayload(surface, report);
    if (payload === null) return null;
    const context = createTextureExpressionContext(surface.span, report);
    const prepared = prepareTexture(payload, context, contract, usages, surface.materialProperties);
    if (prepared === null) return null;
    for (const { paintKey } of prepared.charts)
      paintUses.set(paintKey, (paintUses.get(paintKey) ?? 0) + 1);
    return { bindingSpan: binding.span, surface, path, payload, context, prepared };
  });
};

const materializeSurface = (
  entry: PreparedSurface,
  target: readonly [number, number] | null,
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
): AssetTexturePlan | null =>
  withTextureDiagnostics(entry.context.report, () => {
    const { surface, payload, context } = entry;
    const { report } = context;
    let prepared = entry.prepared;
    if (target !== null && (target[0] !== prepared.width || target[1] !== prepared.height)) {
      const packed =
        prepared.charts.length === 0
          ? { atlas: target, charts: prepared.charts }
          : packChartRects(prepared.charts, target, payload.span, report);
      if (packed === null) return null;
      prepared = {
        ...prepared,
        width: packed.atlas[0],
        height: packed.atlas[1],
        charts: packed.charts,
      };
    }
    const sym = surface.symbol;
    const textureId = `${sym.name.length > 0 ? sym.name : 'surface'}_${sha256Digest(sym.key).slice(7, 19)}`;
    const composed = composeTextureCharts(prepared, context, textureId, sym.key, scene, paintUses);
    if (composed === null || prepared.width <= 0 || prepared.height <= 0 || report.bad) return null;
    const { width, height } = prepared;
    const raster = sealCanonicalTextureRaster({
      background: prepared.background,
      backgroundAlpha: prepared.backgroundAlpha,
      canvasDetails: composed.details,
      alphaMasks: composed.masks,
    });
    const { byteLength, contentHash } = encodeCanonicalPngSummary(
      rasterizeTextureSpec(width, height, raster),
    );
    const surfaceRoles = prepared.charts
      .filter((c): c is PreparedChart & { readonly surfaceRole: string } => Boolean(c.surfaceRole))
      .map((c) => ({
        rect: [c.origin[0], c.origin[1], c.abiWidth, c.abiHeight] as const,
        role: c.surfaceRole,
      }));
    const texture: TextureAsset = {
      id: textureId as AssetId,
      name: sym.name,
      width,
      height,
      source: {
        bucket: 'inline',
        key: `${textureId}.png`,
        contentType: 'image/png',
        contentHash,
        byteLength,
      },
      visible: true,
      sampling: 'nearest',
      colorSpace: 'srgb',
      renderMode: prepared.renderMode,
      ...(prepared.emissionOnly ? { emissionOnly: prepared.emissionOnly } : {}),
      renderSides: surface.material === 'double' ? 'double' : 'auto',
      ...(surfaceRoles.length > 0 ? { surfaceRoles } : {}),
      ...(prepared.defaultSurfaceRole !== undefined
        ? { defaultSurfaceRole: prepared.defaultSurfaceRole }
        : {}),
      ...(composed.pbr ? { pbr: composed.pbr } : {}),
      raster,
    };
    return {
      surfaceSymbol: { modulePath: sym.modulePath, name: sym.name, kind: sym.kind, key: sym.key },
      texture,
      charts: composed.charts,
      telemetry: {
        textureId: texture.id,
        tone: prepared.tone,
        charts: composed.chartTelemetry,
      },
    };
  });

const sharedTargetAtlas = (
  entries: readonly PreparedSurface[],
): readonly [number, number] | null => {
  if (entries.length < 2) return null;
  const declared = entries[0]!.prepared.declaredAtlas;
  let [width, height] = [0, 0];
  for (const { prepared } of entries) {
    const sameDeclared =
      prepared.declaredAtlas?.[0] === declared?.[0] &&
      prepared.declaredAtlas?.[1] === declared?.[1];
    if (!prepared.autoPacked || !sameDeclared) return null;
    width = Math.max(width, prepared.width);
    height = Math.max(height, prepared.height);
  }
  return [width, height];
};

const assetFallbackLocation = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
): { readonly path: string; readonly span: SourceSpan } => {
  const asset =
    hir.assets[ir.asset.key] ??
    Object.values(hir.assets).sort((a, b) => compareText(a.symbol.key, b.symbol.key))[0];
  if (asset !== undefined)
    return { path: hir.modules[asset.symbol.modulePath]?.path ?? hir.rootPath, span: asset.span };
  const instance = [...ir.instances].sort((a, b) => compareText(a.id, b.id))[0];
  if (instance !== undefined) return { path: instance.sourcePath, span: instance.span };
  const binding = [...ir.surfaces].sort((a, b) => compareText(a.surface.key, b.surface.key))[0];
  if (binding !== undefined)
    return {
      path: hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath,
      span: binding.span,
    };
  throw new Error('Texture lowering requires a validated asset source span.');
};

const materializePreparedSurfaces = (
  entries: readonly PreparedSurface[],
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
  diagnostics: readonly AssetDiagnostic[],
  issue: AssetIssue,
) => {
  const target = sharedTargetAtlas(entries);
  const plans: AssetTexturePlan[] = [];
  let resolution: readonly [number, number] | null = null;
  for (const entry of entries) {
    const plan = runMaterialization(entry.path, entry.bindingSpan, diagnostics, issue, () =>
      materializeSurface(entry, target, scene, paintUses),
    );
    if (plan === null) continue;
    if (resolution === null) resolution = [plan.texture.width, plan.texture.height];
    else if (resolution[0] !== plan.texture.width || resolution[1] !== plan.texture.height) {
      issue(
        entry.path,
        entry.bindingSpan,
        'asset.texture.resolution-mismatch',
        'All selected surfaces must use one exact atlas resolution.',
      );
      continue;
    }
    plans.push(plan);
  }
  return { plans, resolution };
};

export const lowerAssetTextures = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
):
  | Readonly<{
      readonly ok: true;
      readonly plans: readonly AssetTexturePlan[];
      readonly resolution: readonly [number, number];
    }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly AssetDiagnostic[] }> => {
  const diagnostics: AssetDiagnostic[] = [];
  const issue = createPlanIssue(diagnostics);
  const usages = collectGeometryUsages(ir.instances, diagnostics, issue);
  if (diagnostics.length > 0)
    return deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  const bySurface = groupBy(usages, (u) => u.surfaceKey);
  const selectedIds = new Set<string>();
  const selected: {
    binding: InstantiatedSurfaceBinding;
    surface: TypedSurface;
    contract: TypedSurfaceContract;
    path: string;
  }[] = [];
  for (const binding of [...ir.surfaces].sort((a, b) =>
    compareText(a.surface.key, b.surface.key),
  )) {
    const { key } = binding.surface;
    if (selectedIds.has(key)) continue;
    selectedIds.add(key);
    const surface = hir.surfaces[key];
    const contract = surface ? hir.surfaceContracts[surface.contract.key] : undefined;
    if (!surface || !contract) continue;
    selected.push({
      binding,
      surface,
      contract,
      path:
        hir.modules[surface.symbol.modulePath]?.path ??
        bySurface.get(key)?.[0]?.path ??
        hir.rootPath,
    });
  }
  for (const usage of usages)
    if (!selectedIds.has(usage.surfaceKey))
      issue(
        usage.path,
        usage.span,
        'asset.texture.unselected-surface',
        `Geometry selects surface "${usage.surfaceKey}" without an asset surface binding.`,
      );
  if (selected.length === 0 && diagnostics.length === 0) {
    const fallback = assetFallbackLocation(hir, ir);
    issue(
      fallback.path,
      fallback.span,
      'asset.texture.missing',
      'The selected asset must materialize at least one surface texture.',
    );
  }
  const scene = buildTextureSceneContext(ir);
  const paintUses = new Map<string, number>();
  const preparedEntries: PreparedSurface[] = [];
  for (const { binding, surface, contract, path } of selected) {
    if (diagnostics.length >= ASSET_BUDGET.diagnostics) break;
    const surfaceUsages = [...(bySurface.get(surface.symbol.key) ?? [])].sort(compareUsage);
    const entry = runMaterialization(path, binding.span, diagnostics, issue, () =>
      prepareSurface(binding, surface, contract, path, surfaceUsages, paintUses, issue),
    );
    if (entry !== null) preparedEntries.push(entry);
  }
  const { plans, resolution } = materializePreparedSurfaces(
    preparedEntries,
    scene,
    paintUses,
    diagnostics,
    issue,
  );
  if (diagnostics.length > 0)
    return deepFreeze({ ok: false, diagnostics: [...diagnostics].sort(compareDiagnostics) });
  return deepFreeze({ ok: true, plans, resolution: resolution! });
};
