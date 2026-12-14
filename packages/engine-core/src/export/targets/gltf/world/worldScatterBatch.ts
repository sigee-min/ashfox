import { modelFrame, fixtureVector as scatterVector } from '../../../../compiler/world/modelFrame';
import { sampleVoxelColumnWater, isWetColumn } from './worldColumns';
import type { WorldScatterInstance, WorldProduct } from '../../../../compiler/world/contract';
import {
  isWorldPropAsset,
  propSpecOf,
  type WorldPropAsset,
} from '../../../../compiler/world/village';
import { fixtureSpecOf } from '../../../../compiler/world/village/propCatalog';
import { hash2d } from '../../../../compiler/world/noise';
import { projectCardinalBasis } from '../../../../model/identity';
import { worldPropAssetOfModel } from '../../../../project/world/propIds';
import type { CompiledModel } from '../../../../model/compiled';
import {
  compileModelToPropBundle,
  compileStructurePropBundle,
  type ModelPropBundle,
  type PropGeometry,
} from './worldModelProp';
import { isBlockStampedAsset } from './worldTreeIndex';
import { splitInstancedPropPaint, type InstancedPropParts } from './worldScatterPaint';

export type CompiledPropModels = ReadonlyMap<string, CompiledModel>;

export type PlacedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
> & {
  readonly scaleVec?: readonly [number, number, number];
  readonly riseY?: number;
};

type ModelPlacement = PlacedWorldProp & { readonly asset: WorldPropAsset };

export type InstancedWorldProp =
  ModelPlacement | (PlacedWorldProp & { readonly bundle: ModelPropBundle });

type FixtureSource = Pick<WorldProduct, 'fixtures' | 'structures' | 'id' | 'surfaces'>;

function hasFixture(product: FixtureSource, asset: string) {
  const structure = fixtureSpecOf(product.fixtures, asset)?.structure;
  const ref = structure && product.structures?.[structure.id];
  return ref && compileStructurePropBundle(product, ref);
}
const fixtureCaches = new WeakMap<WorldProduct, Map<string, ModelPropBundle>>();
const fixtureBundle = (product: WorldProduct, prop: PlacedWorldProp) => {
  const structure = fixtureSpecOf(product.fixtures, prop.asset)?.structure;
  const ref = structure && product.structures?.[structure.id];
  if (!ref?.grid) return undefined;
  const [x, y, z] = prop.position;
  const { height, waterLevel } = sampleVoxelColumnWater(product, x, z);
  const layer = (h: number) =>
    Math.round((h - y) / (prop.scaleVec?.[1] ?? prop.scale)) - (ref.grid!.originY ?? 0);
  const ground = layer(height),
    water = isWetColumn(height, waterLevel) ? layer(waterLevel) : -1;
  const key = JSON.stringify([prop.asset, ground, water]);
  const cache = fixtureCaches.get(product) ?? new Map<string, ModelPropBundle>();
  fixtureCaches.set(product, cache);
  const bundle = cache.get(key) ?? compileStructurePropBundle(product, ref, { ground, water });
  if (!bundle) return undefined;
  cache.set(key, bundle);
  return bundle;
};

export const collectInstancedProps = (
  product: WorldProduct,
  props: readonly PlacedWorldProp[],
): InstancedWorldProp[] => {
  const instances: InstancedWorldProp[] = [];
  for (const prop of props) {
    if (isInstancedWorldProp(prop)) instances.push(prop);
    else {
      const bundle = fixtureBundle(product, prop);
      if (bundle) instances.push({ ...prop, bundle });
    }
  }
  return instances;
};

export const isInstancedWorldProp = (prop: PlacedWorldProp): prop is ModelPlacement =>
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
  product: FixtureSource & Pick<WorldProduct, 'pois' | 'source'>,
): readonly string[] =>
  [
    ...product.pois.map((p) => ({ owner: p.name, asset: p.asset })),
    ...product.source.scatters.map((s) => ({ owner: s.name, asset: s.asset })),
  ]
    .filter(
      ({ asset }) =>
        !isWorldPropAsset(asset) && !isBlockStampedAsset(asset) && !hasFixture(product, asset),
    )
    .map(({ owner, asset }) => `${owner}:${asset}`);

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

const sedanIdsByModels = new WeakMap<CompiledPropModels, readonly string[]>();
const sedanPartsByModels = new WeakMap<CompiledPropModels, InstancedPropParts | null>();

const parkedSedanModelIds = (models: CompiledPropModels): readonly string[] => {
  const cached = sedanIdsByModels.get(models);
  if (cached) return cached;
  const ids = [...models.keys()]
    .filter((id) => worldPropAssetOfModel(id) === 'parked_sedan')
    .sort();
  sedanIdsByModels.set(models, ids);
  return ids;
};

/** Chooses the authored paint variant using the same ID for every draw of a placement. */
export const placedPropModelId = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
): string => {
  if (inst.asset !== 'parked_sedan' || !models) return inst.asset;
  const [x, , z] = inst.position;
  const ids = parkedSedanModelIds(models);
  const sample = hash2d(Math.round(x * 100), Math.round(z * 100), 0);
  return ids[Math.floor(sample * ids.length)] ?? inst.asset;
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

/** All compatible sedan paint variants reuse the same opaque instanced geometry. */
export const instancedPropParts = (
  modelId: string,
  models: CompiledPropModels | undefined,
): InstancedPropParts | undefined => {
  if (modelId !== 'parked_sedan' || !models) return undefined;
  const cached = sedanPartsByModels.get(models);
  if (cached !== undefined) return cached ?? undefined;
  const solids = new Map(
    parkedSedanModelIds(models).map((id) => [id, resolvePropBundle(id, models).solid]),
  );
  const parts = splitInstancedPropPaint(solids);
  sedanPartsByModels.set(models, parts ?? null);
  return parts;
};

export const resolvePlacedPropBundle = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
): ModelPropBundle =>
  'bundle' in inst ? inst.bundle : resolvePropBundle(placedPropModelId(inst, models), models);
