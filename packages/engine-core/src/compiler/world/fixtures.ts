import { modelFrame } from './modelFrame';
import { worldPropAssetOfModel, type WorldPropAsset } from '../../project/world/propIds';
import { measureFixture } from './placementShape';
import type { WorldSourceUnit } from '../../project/world/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import { fixtureSpecOf, STANDARD_FIXTURES, type FixtureCatalog } from './village/propCatalog';
import type { CompiledModel } from '../../model/compiled';
import type { WorldStructureCatalog } from './contract';

export const modelFixture = (
  asset: WorldPropAsset,
  model: CompiledModel,
): FixtureCatalog[string] => {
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
