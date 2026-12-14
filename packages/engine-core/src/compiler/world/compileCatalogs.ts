import { modelFrame } from './modelFrame';
import { worldPropAssetOfModel, type WorldPropAsset } from '../../project/world/propIds';
import { measureFixture } from './placementShape';
import type { WorldSourceUnit } from '../../project/world/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import { fixtureSpecOf, STANDARD_FIXTURES, type FixtureCatalog } from './village/propCatalog';
import type { WorldViewContext } from '../camera/views';
import type { CompiledModel } from '../../model/compiled';
import type { SpriteProduct } from '../sprite/contract';
import type { FloraCellId } from '../../project/directory/worldFlora';
import type { WorldNaturalCatalog } from './naturalCatalog';
import type { AshfoxSettingsOverride } from '../../settings';
import type { WorldStructureCatalog, WorldStructureRef } from './contract';
import type { WorldTreeCatalog } from './treeVariant';
import type { ResolvedWorldAmbience } from './ambienceDesign';
import type { ResolvedWorldAmbient } from './ambientDesign';
import type { ResolvedWorldWaterLibrary } from './waterLook';

const serializeWorldStructures = (
  catalog: WorldStructureCatalog,
): Record<string, WorldStructureRef> | undefined => {
  if (catalog.size === 0) return undefined;
  const out: Record<string, WorldStructureRef> = {};
  for (const key of [...catalog.keys()].sort()) {
    const ref = catalog.get(key)!;
    out[ref.id] = ref;
  }
  return out;
};

/** Imported structure, tree, and model catalogs as product fields (each omitted when empty). */
export const serializeWorldCatalogs = (inputs: WorldCompileInputs) => {
  const structures = serializeWorldStructures(inputs.structures);
  const trees = inputs.trees && Object.keys(inputs.trees).length > 0 ? inputs.trees : undefined;
  const naturalProps =
    inputs.naturalProps && Object.keys(inputs.naturalProps).length > 0
      ? inputs.naturalProps
      : undefined;
  const models = inputs.models && inputs.models.size > 0 ? inputs.models : undefined;
  return {
    structures: structures ?? {},
    catalogs: {
      surfaces: inputs.surfaces,
      ...(structures ? { structures } : {}),
      ...(trees ? { trees } : {}),
      ...(naturalProps ? { naturalProps } : {}),
      ...(models ? { models } : {}),
    },
  };
};

export interface WorldCompileInputs extends WorldViewContext {
  readonly structures: WorldStructureCatalog;
  /** Compiled `role = tree` species imports; world tree stamping places nothing else. */
  readonly trees?: WorldTreeCatalog;
  /** Compiled `role = prop` natural family imports (boulders, fallen logs, shrubs/hedges). */
  readonly naturalProps?: WorldNaturalCatalog;
  /** Pre-compiled directory `.ashfox` prop models available to the world without reparsing. */
  readonly models?: ReadonlyMap<string, CompiledModel>;
  /** Generated dressing requests geometry before trying its first placement. */
  readonly implicitModels?: ReadonlyMap<WorldPropAsset, () => CompiledModel | undefined>;
  readonly floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly settings?: AshfoxSettingsOverride;
  /** Resolved `std/core/vfx/ambient` presets and attachment rules (`resolveWorldAmbient`). */
  readonly ambient: ResolvedWorldAmbient;
  /** Resolved `std/core/water/presets` presets and derivation rules (`resolveWorldWaterModule`). */
  readonly water: ResolvedWorldWaterLibrary;
  /** Resolved `std/core/ambience/presets` presets and attach rules (`resolveWorldAmbience`). */
  readonly surfaces: readonly import('../surface/surfaces').WorldSurface[];
  readonly ambience: ResolvedWorldAmbience;
}

const modelFixture = (asset: WorldPropAsset, model: CompiledModel): FixtureCatalog[string] => {
  const spec = STANDARD_FIXTURES[asset];
  const { geometry, bounds } = modelFrame(model, spec.mountHeightM?.[1]);
  if (!spec.hangs) return { ...spec, geometry };
  const {
    footprint: [w, d],
    center: pivot,
    height,
  } = bounds;
  return {
    ...spec,
    geometry: { footprint: [w, d], pivot, height },
    half: [w / 2, d / 2],
    mountHeightM: [pivot[1], pivot[1] + height],
  };
};

const modelFixtures = (models?: ReadonlyMap<string, CompiledModel>) => {
  const project = new Map<string, FixtureCatalog[string]>();
  for (const [name, model] of models ?? []) {
    const asset = worldPropAssetOfModel(name);
    if (asset && !project.has(asset)) project.set(asset, modelFixture(asset, model));
  }
  return project;
};

/** Imported prop structures use their local block envelope (one block per metre). */
export const worldFixtures = (
  source: WorldSourceUnit,
  structures: WorldStructureCatalog,
  file: string,
  models?: ReadonlyMap<string, CompiledModel>,
): FixtureCatalog => {
  const project = modelFixtures(models);
  for (const { asset, span } of [...source.pois, ...source.scatters]) {
    if (project.has(asset) || fixtureSpecOf(STANDARD_FIXTURES, asset)) continue;
    const ref = structures.get(asset);
    if (!ref) continue;
    if (ref.role !== 'prop')
      failWorldImport(file, span, 'role = prop structure for a fixture', asset);
    const [w, h, d] = ref.size;
    project.set(asset, {
      kind: 'structure',
      ...(ref.grid ? { geometry: measureFixture(ref.grid) } : {}),
      half: [w / 2, d / 2],
      structure: { id: ref.id, heightM: h },
    });
  }
  return project.size
    ? { ...STANDARD_FIXTURES, ...Object.fromEntries(project) }
    : STANDARD_FIXTURES;
};

// Placement can request any candidate, but the published catalog must be plain data
// and must not retain the workspace or compile unused providers during serialization.
export const placementFixtures = (source: WorldSourceUnit, inputs: WorldCompileInputs) => {
  const base = worldFixtures(source, inputs.structures, inputs.file, inputs.models);
  if (!inputs.implicitModels?.size) return { fixtures: base, resolved: base };
  const fixtures = { ...base };
  const resolved = { ...base };
  for (const [asset, load] of inputs.implicitModels) {
    let spec: FixtureCatalog[string] | undefined;
    Object.defineProperty(fixtures, asset, {
      enumerable: true,
      get() {
        if (spec) return spec;
        const model = load();
        spec = model ? modelFixture(asset, model) : base[asset];
        resolved[asset] = spec;
        return spec;
      },
    });
  }
  return { fixtures, resolved };
};
