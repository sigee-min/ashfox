import { deepFreeze, freeze } from '../../../immutable';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { compareText } from '@ashfox/internal-contracts';
import type { TypedAssetHir, TypedSurface, TypedSurfaceContract } from './contract';
import { compareDiagnostics } from './diagnostics';
import type { InstantiatedAssetIr, InstantiatedSurfaceBinding } from './ir';
import type { AssetTexturePlan } from './texture/contract';
import { buildTextureSceneContext } from './texture/scene';
import type { TextureSceneContext } from './texture/raster';
import {
  addIssue,
  collectGeometryUsages,
  compareUsage,
  groupUsagesBySurface,
  MAX_DIAGNOSTICS,
  type CollectedUsage,
  type Location,
} from './texture/usage';
import { layoutAssetTexture, textureOperations, type SurfaceLayout } from './texturePlan';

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

const pathForSurface = (
  hir: TypedAssetHir,
  surface: TypedSurface,
  usages: readonly CollectedUsage[],
): string => hir.modules[surface.symbol.modulePath]?.path ?? usages[0]?.path ?? hir.rootPath;

const pathForBinding = (hir: TypedAssetHir, binding: InstantiatedSurfaceBinding): string =>
  hir.modules[binding.surface.modulePath]?.path ?? hir.rootPath;

const assetLocation = (hir: TypedAssetHir, ir: InstantiatedAssetIr): Location => {
  const asset =
    hir.assets[ir.asset.key] ??
    Object.values(hir.assets).sort((left, right) =>
      compareText(left.symbol.key, right.symbol.key),
    )[0];
  const path = hir.modules[asset?.symbol.modulePath ?? ir.asset.modulePath]?.path ?? hir.rootPath;
  if (asset !== undefined) return { path, span: asset.span };
  const instance = [...ir.instances].sort((left, right) => compareText(left.id, right.id))[0];
  if (instance !== undefined) return { path: instance.sourcePath, span: instance.span };
  const binding = [...ir.surfaces].sort((left, right) =>
    compareText(left.surface.key, right.surface.key),
  )[0];
  if (binding !== undefined) return { path: pathForBinding(hir, binding), span: binding.span };
  throw new Error('Texture lowering requires a validated asset source span.');
};

const registerSurface = (
  binding: InstantiatedSurfaceBinding,
  location: Location,
  selected: Set<string>,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): string | null => {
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
  return key;
};

const selectBinding = (
  binding: InstantiatedSurfaceBinding,
  hir: TypedAssetHir,
  usageBySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  selected: Set<string>,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): SelectedSurface | null => {
  const location: Location = {
    path: pathForBinding(hir, binding),
    span: binding.span,
  };
  const key = registerSurface(binding, location, selected, diagnostics, seen);
  if (key === null) return null;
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
  const surfaceUsages = usageBySurface.get(key) ?? [];
  return {
    binding,
    surface,
    contract,
    path: pathForSurface(hir, surface, surfaceUsages),
  };
};

const selectedSurfaces = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
  usageBySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  usages: readonly CollectedUsage[],
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): readonly SelectedSurface[] => {
  const result: SelectedSurface[] = [];
  const bindings = [...ir.surfaces].sort((left, right) =>
    compareText(left.surface.key, right.surface.key),
  );
  const selected = new Set<string>();
  for (const binding of bindings) {
    const entry = selectBinding(binding, hir, usageBySurface, selected, diagnostics, seen);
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
  return result.sort((left, right) =>
    compareText(left.surface.symbol.key, right.surface.symbol.key),
  );
};

const sameDeclaredAtlas = (
  left: readonly [number, number] | null,
  right: readonly [number, number] | null,
): boolean => {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left[0] === right[0] && left[1] === right[1];
};

interface LayoutEntry {
  readonly item: SelectedSurface;
  readonly layout: SurfaceLayout;
}

const sharedAtlas = (entries: readonly LayoutEntry[]): readonly [number, number] | null => {
  if (entries.length < 2) return null;
  const declared = entries[0]!.layout.declaredAtlas;
  let width = 0;
  let height = 0;
  for (const { layout } of entries) {
    if (!layout.autoPacked || !sameDeclaredAtlas(layout.declaredAtlas, declared)) return null;
    width = Math.max(width, layout.width);
    height = Math.max(height, layout.height);
  }
  return [width, height];
};

const layoutSelectedSurfaces = (
  selected: readonly SelectedSurface[],
  bySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  scene: TextureSceneContext,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
): readonly LayoutEntry[] => {
  const entries: LayoutEntry[] = [];
  const paintUses = new Map<string, number>();
  for (const item of selected) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) break;
    const surfaceUsages = [...(bySurface.get(item.surface.symbol.key) ?? [])].sort(compareUsage);
    const before = diagnostics.length;
    const layout = layoutAssetTexture(
      item.surface,
      item.contract,
      surfaceUsages,
      item.path,
      (path, span, code, message, hint, details) =>
        addIssue(diagnostics, seen, { path, span }, code, message, hint, details),
      scene,
      paintUses,
    );

    if (layout !== null) entries.push({ item, layout });
    else if (diagnostics.length === before) reportFailure(item, diagnostics, seen);
  }
  return entries;
};

const materializeSelectedSurfaces = (
  selected: readonly SelectedSurface[],
  bySurface: ReadonlyMap<string, readonly CollectedUsage[]>,
  scene: TextureSceneContext,
  diagnostics: AssetDiagnostic[],
  seen: Set<string>,
  operations: typeof textureOperations,
): Readonly<{
  readonly plans: readonly AssetTexturePlan[];
  readonly resolution: readonly [number, number] | null;
}> => {
  const entries = layoutSelectedSurfaces(selected, bySurface, scene, diagnostics, seen);
  const target = sharedAtlas(entries);
  const plans: AssetTexturePlan[] = [];
  let resolution: readonly [number, number] | null = null;
  for (const { item, layout } of entries) {
    const before = diagnostics.length;
    const plan = layout.materialize(target, operations);
    if (plan === null) {
      if (diagnostics.length === before) reportFailure(item, diagnostics, seen);
      continue;
    }
    if (resolution === null) resolution = freeze([plan.texture.width, plan.texture.height]);
    else if (resolution[0] !== plan.texture.width || resolution[1] !== plan.texture.height) {
      addIssue(
        diagnostics,
        seen,
        { path: item.path, span: item.binding.span },
        'asset.texture.resolution-mismatch',
        'All selected surfaces must use one exact atlas resolution.',
      );
      continue;
    }
    plans.push(plan);
  }
  return { plans, resolution };
};

const reportFailure = (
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

/** Collect exact geometry chart usages and materialize every selected surface. */
export const lowerAssetTextures = (
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
  operations = textureOperations,
): AssetTextureBindingResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const seen = new Set<string>();
  const usages = collectGeometryUsages(ir.instances, diagnostics, seen);
  // A usage dropped for invalid geometry would cascade into false chart verdicts
  // (unused chart, size mismatch); report the geometry cause alone.
  if (diagnostics.length > 0) {
    return deepFreeze({
      ok: false,
      diagnostics: [...diagnostics].sort(compareDiagnostics),
    });
  }
  const bySurface = groupUsagesBySurface(usages);
  const selected = selectedSurfaces(hir, ir, bySurface, usages, diagnostics, seen);
  if (selected.length === 0 && diagnostics.length === 0) {
    const location = assetLocation(hir, ir);
    addIssue(
      diagnostics,
      seen,
      location,
      'asset.texture.missing',
      'The selected asset must materialize at least one surface texture.',
    );
  }
  const scene = buildTextureSceneContext(ir);
  const { plans, resolution } = materializeSelectedSurfaces(
    selected,
    bySurface,
    scene,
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
