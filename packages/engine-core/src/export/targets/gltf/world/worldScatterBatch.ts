import type { WorldScatterInstance, WorldProduct } from '../../../../compiler/world/contract';
import { isWorldPropAsset, type WorldPropAsset } from '../../../../compiler/world/village';
import { buildProceduralPropBundle, type PropGeometryBundle } from './worldPropVoxels';
import { parkedSedanVariant } from './worldModernProps';
import { isBlockStampedAsset } from './worldTreeIndex';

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

/** Deterministic geometry variant for a placed world prop (e.g. parked sedan paint). */
export const resolvePropVariant = (inst: Pick<InstancedWorldProp, 'asset' | 'position'>): number =>
  inst.asset === 'parked_sedan' ? parkedSedanVariant(inst.position[0], inst.position[2]) : 0;

/** Solid voxel geometry of a catalog prop. */
export const resolvePropBundle = (asset: WorldPropAsset, variant = 0): PropGeometryBundle =>
  buildProceduralPropBundle(asset, variant);
