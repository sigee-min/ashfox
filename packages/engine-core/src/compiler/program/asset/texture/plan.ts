import { choices, compareText } from '@ashfox/internal-contracts';
import { deepFreeze, freeze } from '../../../../immutable';
import type { AssetId, TextureAsset } from '../../../../model';
import { sealCanonicalTextureRaster, type TextureRaster } from '../../../../model/texture';
import type { AssetDiagnostic } from '../../../../project/program/asset/contract';
import type {
  ProgramProperty,
  ProgramTextureDecl,
  ProgramTextureGrain,
  ProgramTexturePalette,
  ProgramTextureStampDecl,
} from '../../../../project/program/syntax/contract';
import { modelSchemas } from '../../../../project/program/syntax/modelSchema';
import { docsHint } from '../../../../project/source/suggest';
import { sha256Digest } from '../../../../provenance/digest';
import { TEXTURE_MAX_RESOLUTION } from '../../../../textures/limits';
import { encodeCanonicalPngSummary } from '../../../../textures/textureRecipe/png';
import { rasterizeTextureSpec } from '../../../../textures/textureRecipe/raster';
import {
  compareDiagnostics,
  withStyleSources,
  type InstantiatedAssetIr,
  type InstantiatedSurfaceBinding,
  type TypedAssetHir,
  type TypedSurface,
  type TypedSurfaceContract,
} from '../ir';
import * as textureCompose from './compose';
import {
  buildTextureSceneContext,
  DEFAULT_CHART_PBR,
  type PreparedChart,
  type PreparedTexture,
} from './ao';
import { readPbrProperties } from './pbr';
import { type TextureSceneContext } from './raster';
import {
  createTextureExpressionContext,
  createTextureReporter,
  properties,
  propertyIssue,
  readInteger,
  readTexelVector,
  surfacePayload,
  type AssetTextureIssue,
  type AssetTexturePlan,
  type AssetTextureUsage,
  type TextureExpressionContext,
  type TextureReporter,
} from './contract';
import { lowerInlinePaint, readPalette, readRole } from './palette';
import { prepareStamps } from './stamps';

import { groupBy, prepareCharts } from './chart';
import {
  addIssue,
  collectGeometryUsages,
  compareUsage,
  MAX_DIAGNOSTICS,
  type CollectedUsage,
  type Location,
} from './usage';

// ── Texture header & preparation ─────────────────────────────────────────────────────────────

const ALLOWED_TOP_STATEMENTS = new Set([
  'property',
  'palette',
  'chart',
  'grain',
  'tone',
  'stamp-decl',
]);
const TEXTURE_PROPERTY_KEYS = Object.keys(modelSchemas.texture.fields);

const readTextureDensity = (
  entry: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): 1 | 2 | 4 | null => {
  if (entry === undefined) return 1;
  const val = readInteger(
    entry.value,
    context,
    'plain',
    report.path,
    propertyIssue(report),
    entry.span,
  );
  if (val === 1n || val === 2n || val === 4n) return Number(val) as 1 | 2 | 4;
  report.report(
    entry.value.span,
    'asset.texture.invalid-density',
    'Texture density must be 1, 2, or 4.',
  );
  return null;
};

const readRenderMode = (
  entry: ProgramProperty | undefined,
  report: TextureReporter,
): 'default' | 'emissive' | null => {
  if (entry === undefined) return 'default';
  const raw = entry.value.kind === 'name' ? entry.value.value : '';
  const modes = modelSchemas.texture.fields.render_mode.type.values;
  const mode = modes.find((m) => m === raw);
  if (mode) return mode;
  report.report(
    entry.value.span,
    'asset.texture.invalid-render-mode',
    `Texture render_mode must be one of ${modes.join(', ')}.`,
    docsHint('surface'),
    raw ? choices(raw, modes) : undefined,
  );
  return null;
};

const readAtlasDimensions = (
  atlas: ProgramProperty | undefined,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{ readonly explicit: readonly [number, number] | null }> | null => {
  if (atlas === undefined) return { explicit: null };
  const val = readTexelVector(
    atlas.value,
    context,
    2,
    report.path,
    propertyIssue(report),
    atlas.span,
  );
  if (
    val === null ||
    val[0]! <= 0 ||
    val[1]! <= 0 ||
    val[0]! > TEXTURE_MAX_RESOLUTION ||
    val[1]! > TEXTURE_MAX_RESOLUTION
  ) {
    report.report(
      atlas.value.span,
      'asset.texture.invalid-atlas',
      `Texture atlas width and height must each be from 1 to ${TEXTURE_MAX_RESOLUTION} texels.`,
    );
    return null;
  }
  return { explicit: [val[0]!, val[1]!] as const };
};

const readBackgroundAlpha = (
  alpha: ProgramProperty,
  context: TextureExpressionContext,
  report: TextureReporter,
): 0 | 255 | null => {
  const val = readInteger(
    alpha.value,
    context,
    'plain',
    report.path,
    propertyIssue(report),
    alpha.span,
  );
  if (val !== 0n && val !== 255n) {
    report.report(
      alpha.value.span,
      'asset.texture.invalid-alpha',
      'Texture background alpha must be exactly zero or 255.',
    );
    return null;
  }
  return val === 0n ? 0 : 255;
};

const readTextureHeader = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  materialProperties: readonly ProgramProperty[] | undefined,
  report: TextureReporter,
) => {
  const materialPbr =
    materialProperties && materialProperties.length > 0
      ? readPbrProperties(
          new Map(materialProperties.map((p) => [p.name, p])),
          DEFAULT_CHART_PBR,
          context,
          report,
        )
      : DEFAULT_CHART_PBR;
  if (materialPbr === null) return null;
  const top = properties(
    payload.statements.filter((s): s is ProgramProperty => s.kind === 'property'),
    TEXTURE_PROPERTY_KEYS,
    payload.span,
    report.path,
    propertyIssue(report),
  );
  if (top === null) return null;
  const background = top.get('background');
  const alpha = top.get('background_alpha');
  if (background === undefined || alpha === undefined) {
    report.report(
      payload.span,
      'asset.texture.missing-property',
      'Texture requires background and background_alpha properties.',
    );
    return null;
  }
  const dimensions = readAtlasDimensions(top.get('atlas'), context, report);
  const backgroundAlpha = readBackgroundAlpha(alpha, context, report);
  const density = readTextureDensity(top.get('density'), context, report);
  const renderMode = readRenderMode(top.get('render_mode'), report);
  const defaultPbr = readPbrProperties(top, materialPbr, context, report);
  const roleProp = top.get('surface_role');
  let defaultSurfaceRole: string | undefined | null = undefined;
  if (roleProp !== undefined) {
    if (roleProp.value.kind === 'name' && roleProp.value.value.length > 0)
      defaultSurfaceRole = roleProp.value.value;
    else {
      report.report(
        roleProp.value.span,
        'asset.texture.invalid-surface-role',
        'A surface_role must be an identifier.',
      );
      defaultSurfaceRole = null;
    }
  }
  if (
    dimensions === null ||
    backgroundAlpha === null ||
    density === null ||
    renderMode === null ||
    defaultPbr === null ||
    defaultSurfaceRole === null
  ) {
    return null;
  }
  return {
    background,
    explicitAtlas: dimensions.explicit,
    backgroundAlpha,
    density,
    renderMode,
    defaultPbr,
    ...(defaultSurfaceRole !== undefined ? { defaultSurfaceRole } : {}),
  };
};

const readTextureBlocks = (payload: ProgramTextureDecl, report: TextureReporter) => {
  const palettes = payload.statements.filter(
    (e): e is ProgramTexturePalette => e.kind === 'palette',
  );
  const grains = payload.statements.filter((e): e is ProgramTextureGrain => e.kind === 'grain');
  const tones = payload.statements.filter(
    (e): e is Extract<ProgramTextureDecl['statements'][number], { kind: 'tone' }> =>
      e.kind === 'tone',
  );
  if (palettes.length !== 1) {
    report.report(
      payload.span,
      'asset.texture.palette-count',
      'Texture requires exactly one palette block.',
    );
    return null;
  }
  if (grains.length > 1) {
    report.report(
      grains[1]!.span,
      'asset.texture.grain-count',
      'Texture may declare at most one grain block.',
    );
    return null;
  }
  const grain =
    grains[0] ??
    ({
      kind: 'grain',
      algorithm: 'none',
      seed: null,
      span: payload.span,
    } as const);
  if (grain.seed !== null && grain.seed.name !== 'seed') {
    report.report(
      grain.seed.span,
      'asset.texture.invalid-grain',
      'Grain accepts only the seed property.',
    );
    return null;
  }
  if (tones.length > 1) {
    report.report(
      tones[1]!.span,
      'asset.texture.duplicate-tone',
      'Texture may declare tone only once.',
    );
    return null;
  }
  return {
    palette: palettes[0]!,
    grain,
    tone: tones[0]?.mode ?? ('none' as const),
  };
};

const validateTopStatements = (payload: ProgramTextureDecl, report: TextureReporter): boolean => {
  for (const statement of payload.statements) {
    if (!ALLOWED_TOP_STATEMENTS.has(statement.kind)) {
      report.report(
        payload.span,
        'asset.texture.invalid-statement',
        'Texture contains an unsupported top-level statement.',
      );
    }
  }
  return !report.bad;
};

const prepareTexture = (
  payload: ProgramTextureDecl,
  context: TextureExpressionContext,
  contract: TypedSurfaceContract,
  usages: readonly AssetTextureUsage[],
  report: TextureReporter,
  materialProperties?: readonly ProgramProperty[],
  targetAtlas?: readonly [number, number],
): PreparedTexture | null => {
  if (!validateTopStatements(payload, report)) return null;
  const header = readTextureHeader(payload, context, materialProperties, report);
  const blocks = header ? readTextureBlocks(payload, report) : null;
  if (header === null || blocks === null) return null;
  const palette = readPalette(blocks.palette, context, report.path, propertyIssue(report));
  if (palette === null) return null;
  const bgRole = readRole(
    header.background.value,
    palette,
    false,
    report.path,
    propertyIssue(report),
    header.background.span,
  );
  const stampDecls = payload.statements.filter(
    (e): e is ProgramTextureStampDecl => e.kind === 'stamp-decl',
  );
  const stamps = bgRole ? prepareStamps(stampDecls, palette, report) : null;
  if (bgRole === null || stamps === null) return null;
  const inline = lowerInlinePaint(payload, palette, context, report);
  const layout = prepareCharts(
    inline.payload,
    contract,
    targetAtlas ?? header.explicitAtlas,
    header.density,
    usages,
    context,
    inline.palette,
    header.defaultPbr,
    report,
    header.defaultSurfaceRole,
  );
  if (layout === null || report.bad) return null;
  return Object.freeze({
    width: layout.atlas[0],
    height: layout.atlas[1],
    declaredAtlas: header.explicitAtlas,
    autoPacked: layout.charts.every((c) => c.autoPacked),
    density: header.density,
    renderMode: header.renderMode,
    background: bgRole.role.kind === 'ramp' ? bgRole.role.base : bgRole.role.color,
    backgroundAlpha: header.backgroundAlpha,
    palette: inline.palette,
    stamps,
    charts: layout.charts,
    grain: blocks.grain,
    tone: blocks.tone,
    defaultPbr: header.defaultPbr,
    ...(header.defaultSurfaceRole !== undefined
      ? { defaultSurfaceRole: header.defaultSurfaceRole }
      : {}),
  });
};

// ── Surface materialization & lowering entry point ───────────────────────────────────────────

const textureOperations = freeze({
  rasterizeTextureSpec,
  encodeCanonicalPngSummary,
});

type AssetTextureBindingResult =
  | Readonly<{
      readonly ok: true;
      readonly plans: readonly AssetTexturePlan[];
      readonly resolution: readonly [number, number];
    }>
  | Readonly<{
      readonly ok: false;
      readonly diagnostics: readonly AssetDiagnostic[];
    }>;

interface SelectedSurface {
  readonly binding: InstantiatedSurfaceBinding;
  readonly surface: TypedSurface;
  readonly contract: TypedSurfaceContract;
  readonly path: string;
}

interface PreparedSurfaceEntry {
  readonly item: SelectedSurface;
  readonly payload: ProgramTextureDecl;
  readonly context: TextureExpressionContext;
  readonly report: TextureReporter;
  readonly usages: readonly CollectedUsage[];
  readonly initial: PreparedTexture;
}

const textureIdFor = (key: string, name: string): string =>
  (name.length > 0 ? name : 'surface') + '_' + sha256Digest(key).slice(7, 19);

const buildTextureAsset = (
  surface: TypedSurface,
  textureId: string,
  operations: typeof textureOperations,
  prepared: PreparedTexture,
  composed: NonNullable<ReturnType<typeof textureCompose.composeTextureCharts>>,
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
    .filter((chart): chart is PreparedChart & { readonly surfaceRole: string } =>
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

const validateUsagesForContract = (
  usages: readonly AssetTextureUsage[],
  contract: TypedSurfaceContract,
  report: TextureReporter,
): boolean => {
  let valid = true;
  const known = new Set(Object.keys(contract.charts));
  for (const usage of usages) {
    if (!known.has(usage.chart)) {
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

const prepareSurfaceEntry = (
  item: SelectedSurface,
  usages: readonly CollectedUsage[],
  paintUses: Map<string, number>,
  issue: AssetTextureIssue,
): PreparedSurfaceEntry | null => {
  const { surface, contract, path } = item;
  const owner = surface.span ?? contract.span;
  const report = createTextureReporter(path, owner, withStyleSources(surface.textureSource, issue));
  return withTextureDiagnostics(report, () => {
    if (surface.material !== contract.material) {
      report.report(
        surface.span,
        'asset.texture.material-mismatch',
        'Texture surface material must match its surface contract.',
      );
      return null;
    }
    if (!validateUsagesForContract(usages, contract, report)) return null;
    const payload = surfacePayload(surface, report);
    if (payload === null) return null;
    const context = createTextureExpressionContext(path, surface.span, propertyIssue(report));
    const initial = prepareTexture(
      payload,
      context,
      contract,
      usages,
      report,
      surface.materialProperties,
    );
    if (initial === null) return null;
    for (const { paintKey } of initial.charts)
      paintUses.set(paintKey, (paintUses.get(paintKey) ?? 0) + 1);
    return { item, payload, context, report, usages, initial };
  });
};

const materializeSurfaceEntry = (
  entry: PreparedSurfaceEntry,
  target: readonly [number, number] | null,
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
  operations: typeof textureOperations,
): AssetTexturePlan | null =>
  withTextureDiagnostics(entry.report, () => {
    const { item, payload, context, report, usages, initial } = entry;
    const resized =
      target !== null && (target[0] !== initial.width || target[1] !== initial.height);
    const prepared = resized
      ? prepareTexture(
          payload,
          context,
          item.contract,
          usages,
          report,
          item.surface.materialProperties,
          target,
        )
      : initial;
    if (prepared === null) return null;
    const textureId = textureIdFor(item.surface.symbol.key, item.surface.symbol.name);
    const composed = textureCompose.composeTextureCharts(
      prepared,
      context,
      textureId,
      report,
      item.surface.symbol.key,
      scene,
      paintUses,
    );
    if (composed === null || prepared.width <= 0 || prepared.height <= 0 || report.bad) return null;
    const texture = buildTextureAsset(item.surface, textureId, operations, prepared, composed);
    return freeze({
      surfaceSymbol: freeze({
        modulePath: item.surface.symbol.modulePath,
        name: item.surface.symbol.name,
        kind: item.surface.symbol.kind,
        key: item.surface.symbol.key,
      }),
      texture,
      charts: composed.charts,
      telemetry: freeze({
        textureId: texture.id,
        tone: prepared.tone,
        defaultGrain: prepared.grain.algorithm,
        charts: composed.chartTelemetry,
      }),
    });
  });

const selectSurfaceBinding = (
  binding: InstantiatedSurfaceBinding,
  hir: TypedAssetHir,
  bySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  selected: Set<string>,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): SelectedSurface | null => {
  const path = hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath;
  const location: Location = { path, span: binding.span };
  const key = binding.surface?.key;
  if (typeof key !== 'string' || key.length === 0) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.surface-reference',
      'Selected texture surfaces require a complete nominal identity.',
    );
    return null;
  }
  if (selected.has(key)) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.duplicate-surface',
      `Surface "${key}" is selected more than once.`,
    );
    return null;
  }
  selected.add(key);
  const surface = hir.surfaces[key];
  const contract = surface === undefined ? undefined : hir.surfaceContracts[surface.contract.key];
  if (surface === undefined) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.missing-surface',
      `Selected surface "${key}" is not present in typed HIR.`,
    );
    return null;
  }
  if (contract === undefined || binding.contract.key !== surface.contract.key) {
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.contract-mismatch',
      `Selected surface "${key}" does not resolve to its typed contract.`,
    );
    return null;
  }
  const surfaceUsages = bySurface.get(key) ?? [];
  return {
    binding,
    surface,
    contract,
    path: hir.modules[surface.symbol.modulePath]?.path ?? surfaceUsages[0]?.path ?? hir.rootPath,
  };
};

const selectSurfaces = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
  bySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  usages: readonly CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): readonly SelectedSurface[] => {
  const result: SelectedSurface[] = [];
  const selected = new Set<string>();
  for (const binding of [...ir.surfaces].sort((a, b) =>
    compareText(a.surface.key, b.surface.key),
  )) {
    const entry = selectSurfaceBinding(binding, hir, bySurface, selected, diagnostics, seen);
    if (entry !== null) result.push(entry);
  }
  for (const usage of usages) {
    if (!selected.has(usage.surfaceKey)) {
      addIssue(
        diagnostics,
        seen,
        usage,
        'asset.texture.unselected-surface',
        `Geometry selects surface "${usage.surfaceKey}" without an asset surface binding.`,
      );
    }
  }
  return result.sort((a, b) => compareText(a.surface.symbol.key, b.surface.symbol.key));
};

const sharedTargetAtlas = (
  entries: readonly PreparedSurfaceEntry[],
): readonly [number, number] | null => {
  if (entries.length < 2) return null;
  const declared = entries[0]!.initial.declaredAtlas;
  let width = 0;
  let height = 0;
  for (const { initial } of entries) {
    const sameDeclared =
      (!initial.declaredAtlas && !declared) ||
      (initial.declaredAtlas !== null &&
        declared !== null &&
        initial.declaredAtlas[0] === declared[0] &&
        initial.declaredAtlas[1] === declared[1]);
    if (!initial.autoPacked || !sameDeclared) return null;
    width = Math.max(width, initial.width);
    height = Math.max(height, initial.height);
  }
  return [width, height];
};

const assetFallbackLocation = (hir: TypedAssetHir, ir: InstantiatedAssetIr): Location => {
  const asset =
    hir.assets[ir.asset.key] ??
    Object.values(hir.assets).sort((a, b) => compareText(a.symbol.key, b.symbol.key))[0];
  if (asset !== undefined) {
    return {
      path: hir.modules[asset.symbol.modulePath]?.path ?? hir.rootPath,
      span: asset.span,
    };
  }
  const instance = [...ir.instances].sort((a, b) => compareText(a.id, b.id))[0];
  if (instance !== undefined) return { path: instance.sourcePath, span: instance.span };
  const binding = [...ir.surfaces].sort((a, b) => compareText(a.surface.key, b.surface.key))[0];
  if (binding !== undefined) {
    return {
      path: hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath,
      span: binding.span,
    };
  }
  throw new Error('Texture lowering requires a validated asset source span.');
};

const reportMaterializationFailure = (
  item: SelectedSurface,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): void => {
  addIssue(
    diagnostics,
    seen,
    { path: item.path, span: item.binding.span },
    'asset.texture.materialization',
    'Selected surface texture could not be materialized.',
  );
};

const materializePreparedSurfaces = (
  entries: readonly PreparedSurfaceEntry[],
  scene: TextureSceneContext,
  paintUses: ReadonlyMap<string, number>,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
  operations: typeof textureOperations,
): Readonly<{
  readonly plans: readonly AssetTexturePlan[];
  readonly resolution: readonly [number, number] | null;
}> => {
  const target = sharedTargetAtlas(entries);
  const plans: AssetTexturePlan[] = [];
  let resolution: readonly [number, number] | null = null;
  for (const entry of entries) {
    const before = diagnostics.length;
    const plan = materializeSurfaceEntry(entry, target, scene, paintUses, operations);
    if (plan === null) {
      if (diagnostics.length === before)
        reportMaterializationFailure(entry.item, diagnostics, seen);
      continue;
    }
    if (resolution === null) resolution = freeze([plan.texture.width, plan.texture.height]);
    else if (resolution[0] !== plan.texture.width || resolution[1] !== plan.texture.height) {
      addIssue(
        diagnostics,
        seen,
        { path: entry.item.path, span: entry.item.binding.span },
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
  operations = textureOperations,
): AssetTextureBindingResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const seen = new Set<string>();
  const usages = collectGeometryUsages(ir.instances, diagnostics, seen);
  if (diagnostics.length > 0) {
    return deepFreeze({
      ok: false,
      diagnostics: [...diagnostics].sort(compareDiagnostics),
    });
  }
  const bySurface = groupBy(usages, (u) => u.surfaceKey);
  const selected = selectSurfaces(hir, ir, bySurface, usages, diagnostics, seen);
  if (selected.length === 0 && diagnostics.length === 0) {
    addIssue(
      diagnostics,
      seen,
      assetFallbackLocation(hir, ir),
      'asset.texture.missing',
      'The selected asset must materialize at least one surface texture.',
    );
  }
  const scene = buildTextureSceneContext(ir);
  const paintUses = new Map<string, number>();
  const preparedEntries: PreparedSurfaceEntry[] = [];
  const issueSink: AssetTextureIssue = (path, span, code, message, hint, details) =>
    addIssue(diagnostics, seen, { path, span }, code, message, hint, details);
  for (const item of selected) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) break;
    const surfaceUsages = [...(bySurface.get(item.surface.symbol.key) ?? [])].sort(compareUsage);
    const before = diagnostics.length;
    const entry = prepareSurfaceEntry(item, surfaceUsages, paintUses, issueSink);
    if (entry !== null) preparedEntries.push(entry);
    else if (diagnostics.length === before) reportMaterializationFailure(item, diagnostics, seen);
  }
  const { plans, resolution } = materializePreparedSurfaces(
    preparedEntries,
    scene,
    paintUses,
    diagnostics,
    seen,
    operations,
  );
  if (diagnostics.length > 0) {
    return deepFreeze({
      ok: false,
      diagnostics: [...diagnostics].sort(compareDiagnostics),
    });
  }
  return deepFreeze({ ok: true, plans, resolution: resolution! });
};
