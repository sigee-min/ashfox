import type { WorldScatterInstance, WorldProduct } from '../../../../compiler/world/contract';
import {
  isWorldPropAsset,
  propSpecOf,
  worldPropModelId,
  type WorldPropAsset,
} from '../../../../compiler/world/village';
import type { CompiledModel } from '../../../../model/compiled';
import {
  compileModelToPropBundle,
  type ModelPropBundle,
  type PropBounds,
  type PropGeometry,
} from './worldModelProp';
import { isBlockStampedAsset } from './worldTreeIndex';

export type CompiledPropModels = ReadonlyMap<string, CompiledModel>;

export type PlacedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
> & {
  readonly scaleVec?: readonly [number, number, number];
  readonly riseY?: number;
};

export type InstancedWorldProp = PlacedWorldProp & {
  readonly asset: WorldPropAsset;
};

export const isInstancedWorldProp = (prop: PlacedWorldProp): prop is InstancedWorldProp =>
  isWorldPropAsset(prop.asset);

const poseOf = (p: {
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
  readonly stretchX?: number;
  readonly riseY?: number;
}): PlacedWorldProp => ({
  asset: p.asset,
  position: p.position,
  rotationY: (p.facingDeg * Math.PI) / 180,
  scale: p.scale,
  ...(p.stretchX ? { scaleVec: [p.scale * p.stretchX, p.scale, p.scale] as const } : {}),
  ...(p.riseY ? { riseY: p.riseY } : {}),
});

/** Every authored POI and settlement prop standing inside a region. */
export const collectStandingProps = (
  product: Pick<WorldProduct, 'pois' | 'settlements'>,
  inBox: (x: number, z: number) => boolean,
): {
  readonly pois: readonly PlacedWorldProp[];
  readonly village: readonly PlacedWorldProp[];
} => {
  const inside = (p: { readonly position: readonly [number, number, number] }) =>
    inBox(p.position[0], p.position[2]);
  return {
    pois: product.pois.filter(inside).map(poseOf),
    village: product.settlements.flatMap((s) =>
      (s.village?.props ?? []).filter(inside).map(poseOf),
    ),
  };
};

/** Authored assets with neither a block form nor catalog geometry, as `owner:asset`. */
export const listUndrawnAssets = (
  product: Pick<WorldProduct, 'pois' | 'source'>,
): readonly string[] =>
  [
    ...product.pois.map((p) => ({ owner: p.name, asset: p.asset })),
    ...product.source.scatters.map((s) => ({ owner: s.name, asset: s.asset })),
  ]
    .filter(({ asset }) => !isWorldPropAsset(asset) && !isBlockStampedAsset(asset))
    .map(({ owner, asset }) => `${owner}:${asset}`);

const scatterBundleCache = new WeakMap<CompiledModel, Map<WorldPropAsset, ModelPropBundle>>();

const transformPropGeometry = (
  geom: PropGeometry,
  flipForward: boolean,
  yOffset: number,
): PropGeometry => {
  const positions = new Array<number>(geom.positions.length);
  const normals = new Array<number>(geom.normals.length);
  const sign = flipForward ? -1 : 1;
  for (let i = 0; i < geom.positions.length; i += 3) {
    positions[i] = geom.positions[i]! * sign;
    positions[i + 1] = geom.positions[i + 1]! + yOffset;
    positions[i + 2] = geom.positions[i + 2]! * sign;
    normals[i] = geom.normals[i]! * sign;
    normals[i + 1] = geom.normals[i + 1]!;
    normals[i + 2] = geom.normals[i + 2]! * sign;
  }
  return { ...geom, positions, normals };
};

const adaptBundleToWorldFrame = (
  asset: WorldPropAsset,
  model: CompiledModel,
  base: ModelPropBundle,
): ModelPropBundle => {
  const flipForward = model.forward === 'north';
  const mount = propSpecOf(asset).mountHeightM;
  const yOffset = mount ? mount[1] - base.bounds.size[1] : 0;
  if (!flipForward && yOffset === 0) return base;
  const [minX, minY, minZ] = base.bounds.min;
  const [maxX, maxY, maxZ] = base.bounds.max;
  const bounds: PropBounds = {
    min: [flipForward ? -maxX : minX, minY + yOffset, flipForward ? -maxZ : minZ],
    max: [flipForward ? -minX : maxX, maxY + yOffset, flipForward ? -minZ : maxZ],
    size: base.bounds.size,
  };
  return {
    solid: transformPropGeometry(base.solid, flipForward, yOffset),
    ...(base.emissive
      ? { emissive: transformPropGeometry(base.emissive, flipForward, yOffset) }
      : {}),
    bounds,
  };
};

/** Flattened scatter geometry of a catalog prop from its pre-compiled `.ashfox` model. */
export const resolvePropBundle = (
  asset: WorldPropAsset,
  compiledModels: CompiledPropModels | undefined,
): ModelPropBundle => {
  const modelId = worldPropModelId(asset);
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
