import { modelFrame, fixtureVector as scatterVector } from '../../../../compiler/world/modelFrame';
import { propSpecOf, type WorldPropAsset } from '../../../../compiler/world/village';
import { projectCardinalBasis } from '../../../../model/identity';
import { worldPropAssetOfModel } from '../../../../project/world/propIds';
import type { CompiledModel } from '../../../../model/compiled';
import {
  compileModelToPropBundle,
  type ModelPropBundle,
  type PropGeometry,
} from './worldModelProp';

export type CompiledPropModels = ReadonlyMap<string, CompiledModel>;

const scatterBundleCache = new WeakMap<CompiledModel, Map<WorldPropAsset, ModelPropBundle>>();

type ScatterFrame = ReturnType<typeof projectCardinalBasis>;

const SCATTER_FRAME = projectCardinalBasis('south');

const transformPropGeometry = (
  geom: PropGeometry,
  basis: ScatterFrame,
  yOffset: number,
): PropGeometry => {
  const positions: number[] = [];
  const normals: number[] = [];
  for (let i = 0; i < geom.positions.length; i += 3) {
    positions.push(...scatterVector(geom.positions, i, basis, yOffset));
    normals.push(...scatterVector(geom.normals, i, basis, 0));
  }
  return { ...geom, positions, normals };
};

const adaptBundleToWorldFrame = (
  asset: WorldPropAsset,
  model: CompiledModel,
  base: ModelPropBundle,
): ModelPropBundle => {
  const basis = projectCardinalBasis(model.forward);
  const mount = propSpecOf(asset).mountHeightM;
  const yOffset = modelFrame(model, mount?.[1]).mountOffsetY;
  if (basis === SCATTER_FRAME && yOffset === 0) return base;
  const a = scatterVector(base.bounds.min, 0, basis, yOffset);
  const b = scatterVector(base.bounds.max, 0, basis, yOffset);
  const [right] = basis.right;
  const [forward] = basis.forward;
  return {
    solid: transformPropGeometry(base.solid, basis, yOffset),
    ...(base.emissive ? { emissive: transformPropGeometry(base.emissive, basis, yOffset) } : {}),
    bounds: {
      min: [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])],
      max: [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])],
      size: [base.bounds.size[right], base.bounds.size[1], base.bounds.size[forward]],
    },
  };
};

/** Flattened scatter geometry of a catalog prop from its pre-compiled `.ashfox` model. */
export const resolvePropBundle = (
  modelId: string,
  compiledModels: CompiledPropModels | undefined,
): ModelPropBundle => {
  const asset = worldPropAssetOfModel(modelId);
  if (!asset) throw new Error(`Unknown world prop model ID "${modelId}".`);
  const model = compiledModels?.get(modelId);
  if (!model) {
    throw new Error(
      `Missing compiled .ashfox prop model "${modelId}" for WorldPropAsset "${asset}".`,
    );
  }
  let byAsset = scatterBundleCache.get(model);
  if (!byAsset) {
    byAsset = new Map();
    scatterBundleCache.set(model, byAsset);
  }
  let adapted = byAsset.get(asset);
  if (!adapted) {
    adapted = adaptBundleToWorldFrame(asset, model, compileModelToPropBundle(model));
    byAsset.set(asset, adapted);
  }
  return adapted;
};
