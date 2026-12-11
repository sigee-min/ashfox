import type { GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { linearVertexColors } from '../../../../textures/vertexColor';
import type { PropGeometry } from './worldPropVoxels';
import {
  compilePropPrimitive,
  computeLocalPropBox,
  hasScatterGlow,
  instanceScale,
  samplePropSkyExposure,
  type ScatterMaterialSlots,
} from './worldScatter';
import type { PointExposureSampler } from './worldSkyExposure';
import {
  resolvePropBundle,
  resolvePropVariant,
  type InstancedWorldProp,
} from './worldScatterBatch';
import { emitGpuInstancedGroup, partitionScatterByCost } from './worldScatterInst';

interface MergedPartBuffers {
  readonly pos: number[];
  readonly nrm: number[];
  readonly uv: number[];
  readonly uv1: number[];
  readonly col: number[];
  readonly idx: number[];
}

const createMergedBuffers = (): MergedPartBuffers => ({
  pos: [],
  nrm: [],
  uv: [],
  uv1: [],
  col: [],
  idx: [],
});

const appendPartInstance = (
  dst: MergedPartBuffers,
  src: PropGeometry,
  inst: InstancedWorldProp,
  sx: number,
  sy: number,
  sz: number,
  skyExposure = 1,
): void => {
  const baseV = dst.pos.length / 3;
  const [c, s] = [Math.cos(inst.rotationY), Math.sin(inst.rotationY)];
  const [tx, ty, tz] = inst.position;
  const [invSx, invSy, invSz] = [
    1 / Math.max(1e-4, sx),
    1 / Math.max(1e-4, sy),
    1 / Math.max(1e-4, sz),
  ];
  const box = inst.riseY ? computeLocalPropBox(inst.asset) : undefined;
  const spanX = box ? (box[3] - box[0]) * sx : 0;
  const midX = box ? (box[0] + box[3]) * 0.5 * sx : 0;
  const slopeK = inst.riseY && spanX > 1e-4 ? inst.riseY / spanX : 0;
  const vCount = src.positions.length / 3;
  for (let v = 0; v < vCount; v += 1) {
    const i = v * 3;
    const [lx, ly, lz] = [
      src.positions[i]! * sx,
      src.positions[i + 1]! * sy,
      src.positions[i + 2]! * sz,
    ];
    dst.pos.push(tx + lx * c + lz * s, ty + ly + (lx - midX) * slopeK, tz - lx * s + lz * c);
    const [nx0, ny0, nz0] = [
      src.normals[i]! * invSx - src.normals[i + 1]! * slopeK * invSy,
      src.normals[i + 1]! * invSy,
      src.normals[i + 2]! * invSz,
    ];
    const rx = nx0 * c + nz0 * s;
    const rz = -nx0 * s + nz0 * c;
    const nLen = Math.hypot(rx, ny0, rz) || 1;
    dst.nrm.push(rx / nLen, ny0 / nLen, rz / nLen);
  }
  for (let i = 0; i < src.uvs.length; i += 1) dst.uv.push(src.uvs[i]!);
  for (let v = 0; v < vCount; v += 1) dst.uv1.push(skyExposure, 0);
  for (let i = 0; i < src.colors.values.length; i += 1) dst.col.push(src.colors.values[i]!);
  for (let i = 0; i < src.indices.length; i += 1) dst.idx.push(baseV + src.indices[i]!);
};

const toPropGeometry = (buf: MergedPartBuffers): PropGeometry => ({
  positions: buf.pos,
  normals: buf.nrm,
  uvs: buf.uv,
  colors: linearVertexColors(buf.col, 4),
  indices: buf.idx,
});

const emitSolidScatterNode = (
  nodeName: string,
  meshName: string,
  primitive: GltfPrimitive,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  castShadow: boolean,
  tier: 0 | 1 | 2,
): number => {
  const meshIdx =
    meshes.push({
      name: meshName,
      primitives: [primitive],
      extras: { ashfoxRole: 'scatter_solid', ashfoxCastShadow: castShadow },
    }) - 1;
  return (
    nodes.push({
      name: nodeName,
      mesh: meshIdx,
      extras: {
        ashfoxTier: tier,
        ashfoxRole: 'scatter_solid',
        ashfoxCastShadow: castShadow,
      },
    }) - 1
  );
};

interface MergedScatter {
  readonly solid?: GltfPrimitive;
  readonly glow?: GltfPrimitive;
}

/**
 * One opaque draw of the props not GPU-instanced, and one emissive draw of every prop's glow
 * faces, instanced or not, so lamp heads cost a chunk at most one extra draw.
 */
const compileMergedScatter = (
  coalesced: readonly InstancedWorldProp[],
  all: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  mats: ScatterMaterialSlots,
  skyExposureSampler?: PointExposureSampler,
): MergedScatter => {
  const solid = createMergedBuffers();
  const glow = createMergedBuffers();
  const append = (dst: MergedPartBuffers, inst: InstancedWorldProp, part: 'trunk' | 'glow') => {
    const [sx, sy, sz] = instanceScale(inst);
    const skyExp = samplePropSkyExposure(inst, skyExposureSampler);
    appendPartInstance(
      dst,
      resolvePropBundle(inst.asset, resolvePropVariant(inst))[part],
      inst,
      sx,
      sy,
      sz,
      skyExp,
    );
  };
  for (const inst of coalesced) append(solid, inst, 'trunk');
  if (mats.emissive >= 0) for (const inst of all) append(glow, inst, 'glow');
  return {
    ...(solid.idx.length
      ? {
          solid: compilePropPrimitive(
            writer,
            toPropGeometry(solid),
            mats.solid,
            new Float32Array(solid.uv1),
          ),
        }
      : {}),
    ...(glow.idx.length && mats.emissive >= 0
      ? {
          glow: compilePropPrimitive(
            writer,
            toPropGeometry(glow),
            mats.emissive,
            new Float32Array(glow.uv1),
          ),
        }
      : {}),
  };
};

/** Tier nodes of the coalesced draws: solid props cast near shadows, glow never shadows its lamp. */
const emitMergedTier = (
  merged: MergedScatter,
  chunkName: string,
  tier: 0 | 1 | 2,
  meshes: GltfMesh[],
  nodes: GltfNode[],
): readonly number[] => {
  const out: number[] = [];
  const base = `${chunkName}_LOD${tier}_scatter`;
  const mesh = `${chunkName}_lod${tier}_scatter`;
  if (merged.solid) {
    out.push(emitSolidScatterNode(base, mesh, merged.solid, meshes, nodes, tier < 2, tier));
  }
  if (merged.glow) {
    out.push(
      emitSolidScatterNode(`${base}_glow`, `${mesh}_glow`, merged.glow, meshes, nodes, false, tier),
    );
  }
  return out;
};

/** Coalesces custom village/POI props per LOD tier (using GPU instancing for dense repeats). */
export const appendCoalescedChunkScatter = (
  instances: readonly InstancedWorldProp[],
  chunkName: string,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierNodes: readonly [number, number, number],
  mats: ScatterMaterialSlots,
  useInstancing = true,
  skyExposureSampler?: PointExposureSampler,
): { readonly usesInstancing: boolean; readonly lod0Draws: number } => {
  if (instances.length === 0 || mats.solid < 0) return { usesInstancing: false, lod0Draws: 0 };
  const exposureOf = (inst: InstancedWorldProp): number =>
    samplePropSkyExposure(inst, skyExposureSampler);
  const { instancedGroups, coalesced } = useInstancing
    ? partitionScatterByCost(
        instances,
        mats.emissive >= 0 && instances.some(hasScatterGlow),
        exposureOf,
      )
    : { instancedGroups: [], coalesced: instances };
  const tierInstChildren: [number[], number[], number[]] = [[], [], []];
  const sharedPrimitives = new Map<string, GltfPrimitive>();
  let lod0Draws = 0;
  for (const [asset, group] of instancedGroups) {
    const groupExp = group.length > 0 ? exposureOf(group[0]!) : 1;
    lod0Draws += emitGpuInstancedGroup(
      asset,
      group,
      writer,
      meshes,
      nodes,
      tierInstChildren,
      mats,
      groupExp,
      sharedPrimitives,
    );
  }
  // Each tier draws the same prop geometry. Keep tier-specific nodes and shadow flags.
  const merged = compileMergedScatter(coalesced, instances, writer, mats, skyExposureSampler);
  for (const tier of [0, 1, 2] as const) {
    const added = [
      ...tierInstChildren[tier],
      ...emitMergedTier(merged, chunkName, tier, meshes, nodes),
    ];
    if (added.length === 0) continue;
    const parent = nodes[tierNodes[tier]]!;
    parent.children = parent.children ? [...parent.children, ...added] : added;
  }
  lod0Draws += (merged.solid ? 1 : 0) + (merged.glow ? 1 : 0);
  return { usesInstancing: instancedGroups.length > 0, lod0Draws };
};
