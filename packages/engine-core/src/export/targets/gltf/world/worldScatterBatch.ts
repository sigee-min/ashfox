import type {
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldScatterInstance,
} from '../../../../compiler/world/contract';
import { buildArchGeometry, buildArchLod1Geometry } from './worldArchMesh';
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

export const archAssetForSynth = (
  palette: string,
  archetype: string,
  wallTintR: number,
): string => {
  const variant =
    archetype === 'civic_keep' || archetype === 'rural_homestead'
      ? 0
      : Math.round(wallTintR * 100) % 2;
  return `arch_${palette}_${archetype}_${variant}`;
};

export const pushFortInstances = (
  palette: string,
  fort: NonNullable<NonNullable<WorldCompiledSettlement['village']>['fortification']>,
  inBox: (x: number, z: number) => boolean,
  out: InstancedWorldProp[],
): void => {
  for (const w of fort.wallSegments) {
    const [mx, mz] = [(w.start[0] + w.end[0]) * 0.5, (w.start[1] + w.end[1]) * 0.5];
    if (!inBox(mx, mz)) continue;
    const [dx, dz] = [w.end[0] - w.start[0], w.end[1] - w.start[1]];
    out.push({
      asset: `arch_${palette}_fort_wall`,
      position: [mx, w.baseY, mz],
      rotationY: Math.atan2(-dz, dx),
      scale: 1,
      scaleVec: [Math.hypot(dx, dz), Math.max(4, w.topY - w.baseY), w.thickness],
    });
  }
  for (const t of fort.towers) {
    if (!inBox(t.pos[0], t.pos[1])) continue;
    out.push({
      asset: `arch_${palette}_fort_tower`,
      position: [t.pos[0], t.baseY, t.pos[1]],
      rotationY: 0,
      scale: 1,
      scaleVec: [t.radius * 2, Math.max(6, t.topY - t.baseY), t.radius * 2],
    });
  }
  for (const g of fort.gatehouses) {
    if (!inBox(g.pos[0], g.pos[1])) continue;
    out.push({
      asset: `arch_${palette}_fort_gate`,
      position: [g.pos[0], g.baseY, g.pos[1]],
      rotationY: (g.facingDeg * Math.PI) / 180,
      scale: 1,
      scaleVec: [g.portalWidth + 3.2, Math.max(8, g.topY - g.baseY), 4.4],
    });
  }
};

/** Resolves trunk, optional leaf-block crown, optional rim sprigs, and optional arch LOD1 geometry. */
export const resolvePropBundle = (asset: string) => {
  const arch = buildArchGeometry(asset);
  if (arch) {
    return {
      trunk: arch,
      leafBlocks: null,
      foliage: null,
      lod1: buildArchLod1Geometry(asset),
    };
  }
  const b = buildProceduralPropBundle(asset);
  return { trunk: b.trunk, leafBlocks: b.leafBlocks, foliage: b.foliage, lod1: null };
};
