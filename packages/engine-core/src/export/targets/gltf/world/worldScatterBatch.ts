import { sampleVoxelColumnWater, isWetColumn } from './worldColumns';
import type { WorldScatterInstance, WorldProduct } from '../../../../compiler/world/contract';
import { fixtureSpecOf } from '../../../../compiler/world/village/propCatalog';
import { hash2d } from '../../../../compiler/world/noise';
import { compileStructurePropBundle, type ModelPropBundle } from './worldModelProp';
import { isBlockStampedAsset } from './worldTreeIndex';
import { splitInstancedPropPaint, type InstancedPropParts } from './worldScatterPaint';
import { type CompiledPropModels, resolvePropBundle } from './propBundle';

export type PlacedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
> & {
  readonly treeDesign?: string;
  readonly scaleVec?: readonly [number, number, number];
  readonly paints?: readonly string[];
  readonly mountTop?: number;
  readonly riseY?: number;
};

export type InstancedWorldProp =
  PlacedWorldProp | (PlacedWorldProp & { readonly bundle: ModelPropBundle });

type FixtureSource = Pick<WorldProduct, 'fixtures' | 'structures' | 'id' | 'surfaces'>;

function hasFixture(product: FixtureSource, asset: string) {
  const structure = fixtureSpecOf(product.fixtures, asset)?.structure;
  if (!structure) return !!fixtureSpecOf(product.fixtures, asset);
  const ref = product.structures?.[structure.id];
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
    const spec = fixtureSpecOf(product.fixtures, prop.asset);
    if (product.models?.has(prop.asset) || (spec && !spec.structure))
      instances.push(
        spec?.mountHeightM || spec?.paints
          ? { ...prop, mountTop: spec.mountHeightM?.[1], paints: spec.paints }
          : prop,
      );
    else {
      const bundle = fixtureBundle(product, prop);
      if (bundle) instances.push({ ...prop, bundle });
    }
  }
  return instances;
};

const poseOf = (p: {
  readonly treeDesign?: string;
  readonly asset: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
  readonly stretchX?: number;
  readonly riseY?: number;
}): PlacedWorldProp => ({
  asset: p.asset,
  ...(p.treeDesign ? { treeDesign: p.treeDesign } : {}),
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
  product: FixtureSource & Pick<WorldProduct, 'growth' | 'pois' | 'source' | 'models'>,
): readonly string[] =>
  [
    ...product.pois.map((p) => ({ owner: p.name, asset: p.asset })),
    ...product.source.scatters.map((s) => ({ owner: s.name, asset: s.asset })),
  ]
    .filter(
      ({ asset }) =>
        !product.models?.has(asset) &&
        !isBlockStampedAsset(product.growth, asset) &&
        !hasFixture(product, asset),
    )
    .map(({ owner, asset }) => `${owner}:${asset}`);

type PaintGroup = { ids: string[]; parts?: InstancedPropParts };
const paintCache = new WeakMap<CompiledPropModels, WeakMap<readonly string[], PaintGroup>>();
const paintGroup = (inst: InstancedWorldProp, models: CompiledPropModels | undefined) => {
  const { paints, mountTop } = inst;
  if (!paints || !models) return;
  const groups = paintCache.get(models) ?? new WeakMap<readonly string[], PaintGroup>();
  const cached = groups.get(paints);
  if (cached) return cached;
  const ids = paints.filter((id) => models.has(id)).sort();
  const solids = new Map(ids.map((id) => [id, resolvePropBundle(id, models, mountTop).solid]));
  const group = { ids, parts: ids.length > 1 ? splitInstancedPropPaint(solids) : undefined };
  groups.set(paints, group);
  paintCache.set(models, groups);
  return group;
};
export const placedPropModelId = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
): string => {
  const ids = paintGroup(inst, models)?.ids;
  if (!ids?.length) return inst.asset;
  const [x, , z] = inst.position;
  const sample = hash2d(Math.round(x * 100), Math.round(z * 100), 0);
  return ids[Math.floor(sample * ids.length)] ?? inst.asset;
};
export const instancedPropParts = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
) => paintGroup(inst, models)?.parts;

export const resolvePlacedPropBundle = (
  inst: InstancedWorldProp,
  models: CompiledPropModels | undefined,
): ModelPropBundle =>
  'bundle' in inst
    ? inst.bundle
    : resolvePropBundle(placedPropModelId(inst, models), models, inst.mountTop);
