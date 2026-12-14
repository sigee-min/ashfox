import { sampleVoxelColumnWater, isWetColumn } from './worldColumns';
import type { WorldScatterInstance, WorldProduct } from '../../../../compiler/world/contract';
import { isWorldPropAsset, type WorldPropAsset } from '../../../../compiler/world/village';
import { fixtureSpecOf } from '../../../../compiler/world/village/propCatalog';
import { hash2d } from '../../../../compiler/world/noise';
import { worldPropAssetOfModel } from '../../../../project/world/propIds';
import { compileStructurePropBundle, type ModelPropBundle } from './worldModelProp';
import { isBlockStampedAsset } from './worldTreeIndex';
import { splitInstancedPropPaint, type InstancedPropParts } from './worldScatterPaint';
import { type CompiledPropModels, resolvePropBundle } from './propBundle';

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
