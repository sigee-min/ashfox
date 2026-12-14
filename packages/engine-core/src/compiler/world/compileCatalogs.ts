import { type WorldPropAsset } from '../../project/world/propIds';
import type { WorldSourceUnit } from '../../project/world/contract';
import { type FixtureCatalog } from './village/propCatalog';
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
import { worldFixtures, modelFixture } from './fixtures';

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

/** Serialize layout catalogs once for placement and the final world product. */
export const serializeLayoutCatalogs = (inputs: WorldCompileInputs) => {
  const structures = serializeWorldStructures(inputs.structures);
  const trees = inputs.trees && Object.keys(inputs.trees).length > 0 ? inputs.trees : undefined;
  const naturalProps =
    inputs.naturalProps && Object.keys(inputs.naturalProps).length > 0
      ? inputs.naturalProps
      : undefined;
  return {
    structures: structures ?? {},
    catalogs: {
      surfaces: inputs.surfaces,
      ...(structures ? { structures } : {}),
      ...(trees ? { trees } : {}),
      ...(naturalProps ? { naturalProps } : {}),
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
