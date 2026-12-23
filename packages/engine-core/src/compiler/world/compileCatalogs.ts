import { measureSilhouette } from './silhouette';
import { describeBlockState } from '../structure/tiles';
import { facadeTrim } from './facade';
import { stackedPlacements } from './village/towerStack';
import { resolveSpeciesTrees } from './leafSelection';
import type { WorldCompiledSettlement } from './contract';
import type { AssetProfile } from '../assets/contract';
import { projectCardinalBasis } from '../../model/identity';
import { SourceFailureError } from '../../project/source/failure';
import { fixtureVector, modelFrame } from './modelFrame';
import { measureFixture } from './placementShape';
import type { WorldSourceUnit } from '../../project/world/contract';
import { failWorldImport } from '../../project/world/failure';
import { fixtureSpecOf, type PropSpec, type FixtureCatalog } from './village/propCatalog';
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
import type { ResolvedWorldWaterLibrary } from './waterLibrary';

const serializeWorldStructures = (
  catalog: WorldStructureCatalog,
  placed: ReadonlySet<string>,
): Record<string, WorldStructureRef> | undefined => {
  if (catalog.size === 0) return undefined;
  const out: Record<string, WorldStructureRef> = Object.create(null);
  for (const key of [...catalog.keys()].sort()) {
    const ref = catalog.get(key)!;
    if (out[ref.id]) continue;
    const { grid } = ref;
    if (!grid || !placed.has(ref.id)) {
      out[ref.id] = ref;
      continue;
    }
    const descriptors = ref.blockDescriptors ?? grid.states.map(describeBlockState);
    out[ref.id] = {
      ...ref,
      blockDescriptors: descriptors,
      facadeTrim: facadeTrim(grid, descriptors),
      distantProxy: measureSilhouette(grid, descriptors),
    };
  }
  return out;
};

/** Serialize layout catalogs once for placement and the final world product. */
export const serializeLayoutCatalogs = (
  inputs: WorldCompileInputs,
  settlements: readonly WorldCompiledSettlement[],
) => {
  const placed = new Set(
    settlements.flatMap((s) => stackedPlacements(s.placements).map((p) => p.structure)),
  );
  const structures = serializeWorldStructures(inputs.structures, placed);
  const resolvedTrees = resolveSpeciesTrees(inputs.ambient.growth, inputs.trees, inputs.surfaces);
  const trees = resolvedTrees && Object.keys(resolvedTrees).length > 0 ? resolvedTrees : undefined;
  const naturalProps =
    inputs.naturalProps && Object.keys(inputs.naturalProps).length > 0
      ? inputs.naturalProps
      : undefined;
  return {
    structures: structures ?? {},
    catalogs: {
      growth: inputs.ambient.growth,
      surfaces: inputs.surfaces,
      ...(structures ? { structures } : {}),
      ...(trees ? { trees } : {}),
      ...(naturalProps ? { naturalProps } : {}),
    },
  };
};

export interface WorldCompileInputs extends WorldViewContext {
  readonly civilProfiles: import('./civilProfiles').CivilProfiles;
  readonly stampKits: import('./stampKits').StampKits;
  readonly structures: WorldStructureCatalog;
  /** Compiled tree-tagged species imports; world tree stamping places nothing else. */
  readonly trees?: WorldTreeCatalog;
  /** Compiled prop-tagged natural family imports (boulders, fallen logs, shrubs/hedges). */
  readonly naturalProps?: WorldNaturalCatalog;
  /** Pre-compiled directory `.ashfox` prop models available to the world without reparsing. */
  readonly profiles?: ReadonlyMap<string, AssetProfile>;
  readonly models?: ReadonlyMap<string, CompiledModel>;
  /** Generated dressing requests geometry before trying its first placement. */
  readonly implicitModels?: ReadonlyMap<string, () => CompiledModel | undefined>;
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

const modelFixture = (spec: PropSpec, model: CompiledModel, asset: string): PropSpec => {
  const { geometry, bounds, lightSockets } = modelFrame(model, spec.mountHeightM?.[1]);
  const derived =
    spec.light && spec.light.height === undefined
      ? lightSockets.length > 0
        ? lightSockets
        : (() => {
            throw new SourceFailureError([
              {
                file: spec.fixture?.file ?? '',
                code: 'world.fixture',
                message: `Fixture "${spec.fixture?.id ?? asset}" (${asset}) declares light without height and has no luminous geometry.`,
              },
            ]);
          })()
      : undefined;
  const withSockets = derived ? { ...spec, lightSockets: derived } : spec;
  if (!withSockets.hangs) return { ...withSockets, geometry };
  const {
    footprint: [w, d],
    center: pivot,
    height,
  } = bounds;
  return {
    ...withSockets,
    geometry: { footprint: [w, d], pivot, height },
    half: [w / 2, d / 2],
    mountHeightM: [pivot[1], pivot[1] + height],
  };
};

const profileFixture = (profile: AssetProfile, model: CompiledModel): PropSpec => {
  const { geometry, bounds, localOffsetY } = modelFrame(model);
  const [w, d] = bounds.footprint;
  const basis = projectCardinalBasis(model.forward);
  const lights = profile.sockets
    .filter((a) => a.schema === 'std.toggle_light' && a.props.default_on !== false)
    .map(({ id, position, props }) => ({
      id,
      position: fixtureVector(
        position.map((n) => n / model.textureDensity),
        0,
        basis,
        localOffsetY,
      ),
      color: String(props.color),
    }));
  return {
    kind: 'model',
    geometry: { ...geometry, clearance: profile.clearance },
    half: [w / 2, d / 2],
    ...(profile.collision === 'solid' ? { solidM: bounds.height } : { underfoot: true }),
    ...(lights.length ? { lights } : {}),
  };
};

const modelFixtures = (fixtures: FixtureCatalog, models?: ReadonlyMap<string, CompiledModel>) => {
  const project = new Map<string, PropSpec>();
  for (const [name, model] of models ?? []) {
    const spec = fixtureSpecOf(fixtures, name);
    if (spec) project.set(name, modelFixture(spec, model, name));
  }
  return project;
};

/** Imported prop structures use their local block envelope (one block per metre). */
const worldFixtures = (
  source: WorldSourceUnit,
  fixtures: FixtureCatalog,
  structures: WorldStructureCatalog,
  file: string,
  models?: ReadonlyMap<string, CompiledModel>,
  profiles?: ReadonlyMap<string, AssetProfile>,
): FixtureCatalog => {
  const project = modelFixtures(fixtures, models);
  for (const { asset, span } of [...source.pois, ...source.scatters]) {
    if (project.has(asset) || fixtureSpecOf(fixtures, asset)) continue;
    const profile = profiles?.get(asset);
    if (profile) {
      if (profile.mount !== 'ground') failWorldImport(file, span, 'ground-mounted model', asset);
      project.set(asset, profileFixture(profile, models!.get(asset)!));
      continue;
    }
    const ref = structures.get(asset);
    if (!ref) continue;
    if (ref.building?.policy?.stamp !== 'prop')
      failWorldImport(file, span, 'stamp prop structure for a fixture', asset);
    const [w, h, d] = ref.size;
    project.set(asset, {
      kind: 'structure',
      ...(ref.grid ? { geometry: measureFixture(ref.grid) } : {}),
      half: [w / 2, d / 2],
      structure: { id: ref.id, heightM: h },
    });
  }
  return { ...fixtures, ...Object.fromEntries(project) };
};

// Placement can request any candidate, but the published catalog must be plain data
// and must not retain the workspace or compile unused providers during serialization.
export const placementFixtures = (
  source: WorldSourceUnit,
  inputs: Pick<
    WorldCompileInputs,
    'ambient' | 'structures' | 'file' | 'models' | 'implicitModels' | 'profiles'
  >,
) => {
  const base = worldFixtures(
    source,
    inputs.ambient.fixtures,
    inputs.structures,
    inputs.file,
    inputs.models,
    inputs.profiles,
  );
  if (!inputs.implicitModels?.size) return { fixtures: base, resolved: base };
  const fixtures = { ...base };
  const resolved = { ...base };
  for (const [asset, load] of inputs.implicitModels) {
    let spec: PropSpec | undefined;
    Object.defineProperty(fixtures, asset, {
      enumerable: true,
      get() {
        if (spec) return spec;
        const model = load();
        spec = model ? modelFixture(base[asset]!, model, asset) : base[asset]!;
        resolved[asset] = spec;
        return spec;
      },
    });
  }
  return { fixtures, resolved };
};
