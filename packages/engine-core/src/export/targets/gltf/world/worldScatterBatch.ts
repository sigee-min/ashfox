import type {
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldScatterInstance,
} from '../../../../compiler/world/contract';
import { buildProceduralPropBundle } from './worldPropVoxels';

export type InstancedWorldProp = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
> & {
  readonly scaleVec?: readonly [number, number, number];
};

export const poiToInstancedProps = (pois: readonly WorldCompiledPoi[]): InstancedWorldProp[] =>
  pois.map((p) => ({
    asset: p.asset,
    position: p.position,
    rotationY: (p.facingDeg * Math.PI) / 180,
    scale: p.scale,
  }));

export const villagePropsToInstancedProps = (
  settlements: readonly WorldCompiledSettlement[],
  inBox: (x: number, z: number) => boolean,
): InstancedWorldProp[] => {
  const out: InstancedWorldProp[] = [];
  for (const s of settlements) {
    for (const prop of s.village?.props ?? []) {
      if (!inBox(prop.position[0], prop.position[2])) continue;
      out.push({
        asset: prop.asset,
        position: prop.position,
        rotationY: (prop.facingDeg * Math.PI) / 180,
        scale: prop.scale,
      });
    }
  }
  return out;
};

/** Resolves trunk and optional leaf-block crown for a procedural prop asset. */
export const resolvePropBundle = (asset: string) => {
  const b = buildProceduralPropBundle(asset);
  return { trunk: b.trunk, leafBlocks: b.leafBlocks };
};
