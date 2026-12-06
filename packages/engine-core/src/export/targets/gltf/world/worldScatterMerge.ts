import type { GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { computePositionsBounds } from '../mesh/vertexLayout';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { isArchAsset } from './worldArchMesh';
import { buildProceduralPropLod1Bundle, buildProceduralPropLod2Bundle } from './worldPropLod2';
import { classifyPropAsset, type PropGeometry } from './worldPropVoxels';
import { compilePropPrimitive, instanceScale, type ScatterMatFactories } from './worldScatter';
import { resolvePropBundle, type InstancedWorldProp } from './worldScatterBatch';
import { emitGpuInstancedGroup, partitionScatterByCost } from './worldScatterInst';

interface MergedPartBuffers {
  readonly pos: number[];
  readonly nrm: number[];
  readonly uv: number[];
  readonly col: number[];
  readonly uv1: number[] | null;
  readonly idx: number[];
}

type PropPart = PropGeometry & { readonly uv1?: readonly number[] };

const createMergedBuffers = (withUv1: boolean): MergedPartBuffers => ({
  pos: [],
  nrm: [],
  uv: [],
  col: [],
  uv1: withUv1 ? [] : null,
  idx: [],
});

const fract01 = (v: number): number => v - Math.floor(v);

const resolveTierBundle = (asset: string, tier: 0 | 1 | 2) => {
  if (tier === 0) return resolvePropBundle(asset);
  if (isArchAsset(asset)) {
    const lod1 = resolvePropBundle(asset).lod1;
    return lod1 ? { trunk: lod1, leafBlocks: null, foliage: null } : null;
  }
  return tier === 1 ? buildProceduralPropLod1Bundle(asset) : buildProceduralPropLod2Bundle(asset);
};

const pushBakedUv1 = (
  dstUv1: number[],
  srcUv1: readonly number[],
  vOff: number,
  sy: number,
  instPhase: number,
): void => {
  const u0 = srcUv1[vOff * 2]!;
  const tSway = srcUv1[vOff * 2 + 1]!;
  if (tSway <= 0) {
    dstUv1.push(0, 0);
    return;
  }
  const hBase = Math.floor(u0);
  const phase01 = u0 - hBase;
  const hQ = hBase > 0 ? Math.max(1, Math.round(hBase * sy)) : 0;
  const phaseStep = Math.round(fract01(phase01 + instPhase) * 64) / 64;
  dstUv1.push(hQ + Math.min(63 / 64, Math.max(1 / 64, phaseStep)), Math.round(tSway * 32) / 32);
};

const appendPartInstance = (
  dst: MergedPartBuffers,
  src: PropPart,
  inst: InstancedWorldProp,
  sx: number,
  sy: number,
  sz: number,
): void => {
  const baseV = dst.pos.length / 3;
  const [c, s] = [Math.cos(inst.rotationY), Math.sin(inst.rotationY)];
  const [tx, ty, tz] = inst.position;
  const instPhase = fract01(tx * 0.11 + tz * 0.08);
  const [invSx, invSy, invSz] = [
    1 / Math.max(1e-4, sx),
    1 / Math.max(1e-4, sy),
    1 / Math.max(1e-4, sz),
  ];
  const vCount = src.positions.length / 3;
  for (let v = 0; v < vCount; v += 1) {
    const i = v * 3;
    const [lx, ly, lz] = [
      src.positions[i]! * sx,
      src.positions[i + 1]! * sy,
      src.positions[i + 2]! * sz,
    ];
    dst.pos.push(tx + lx * c + lz * s, ty + ly, tz - lx * s + lz * c);
    const [nx0, ny0, nz0] = [
      src.normals[i]! * invSx,
      src.normals[i + 1]! * invSy,
      src.normals[i + 2]! * invSz,
    ];
    const rx = nx0 * c + nz0 * s;
    const rz = -nx0 * s + nz0 * c;
    const nLen = Math.hypot(rx, ny0, rz) || 1;
    dst.nrm.push(rx / nLen, ny0 / nLen, rz / nLen);
    if (dst.uv1 && src.uv1) pushBakedUv1(dst.uv1, src.uv1, v, sy, instPhase);
  }
  for (let i = 0; i < src.uvs.length; i += 1) dst.uv.push(src.uvs[i]!);
  for (let i = 0; i < src.colors.values.length; i += 1) dst.col.push(src.colors.values[i]!);
  for (let i = 0; i < src.indices.length; i += 1) dst.idx.push(baseV + src.indices[i]!);
};

const compensateChunkWindShift = (uv1: number[] | null, centerX: number, centerZ: number): void => {
  if (!uv1 || uv1.length === 0) return;
  const shift = fract01(centerX * 0.11 + centerZ * 0.08);
  for (let i = 0; i < uv1.length; i += 2) {
    if (uv1[i + 1]! <= 0) continue;
    const hQ = Math.floor(uv1[i]!);
    const phase = Math.round(fract01(uv1[i]! - hQ - shift) * 64) / 64;
    uv1[i] = hQ + Math.min(63 / 64, Math.max(1 / 64, phase));
  }
};

const toPropGeometry = (buf: MergedPartBuffers): PropGeometry => ({
  positions: buf.pos,
  normals: buf.nrm,
  uvs: buf.uv,
  colors: linearVertexColors(buf.col, 4),
  indices: buf.idx,
});

const compileMergedScatterPrims = (
  trunk: MergedPartBuffers,
  leaves: MergedPartBuffers,
  foliage: MergedPartBuffers,
  writer: GltfBinaryWriter,
  scatterMatIdx: number,
  mats: ScatterMatFactories,
): GltfPrimitive[] => {
  const prims: GltfPrimitive[] = [];
  if (trunk.idx.length > 0)
    prims.push(compilePropPrimitive(writer, toPropGeometry(trunk), scatterMatIdx));
  if (leaves.idx.length > 0 && mats.leafBlock) {
    prims.push(
      compilePropPrimitive(
        writer,
        toPropGeometry(leaves),
        mats.leafBlock(),
        leaves.uv1 ?? undefined,
      ),
    );
  }
  if (foliage.idx.length > 0 && mats.foliage) {
    prims.push(
      compilePropPrimitive(
        writer,
        toPropGeometry(foliage),
        mats.foliage(),
        foliage.uv1 ?? undefined,
      ),
    );
  }
  return prims;
};

const buildTierScatterPrimitives = (
  instances: readonly InstancedWorldProp[],
  tier: 0 | 1 | 2,
  writer: GltfBinaryWriter,
  scatterMatIdx: number,
  mats: ScatterMatFactories,
): GltfPrimitive[] => {
  const [trunk, leaves, foliage] = [
    createMergedBuffers(false),
    createMergedBuffers(true),
    createMergedBuffers(true),
  ];
  for (const inst of instances) {
    const bundle = resolveTierBundle(inst.asset, tier);
    if (!bundle) continue;
    const [sx, sy, sz] = instanceScale(inst, classifyPropAsset(inst.asset).species);
    appendPartInstance(trunk, bundle.trunk, inst, sx, sy, sz);
    if (bundle.leafBlocks && mats.leafBlock)
      appendPartInstance(leaves, bundle.leafBlocks, inst, sx, sy, sz);
    if (bundle.foliage && mats.foliage)
      appendPartInstance(foliage, bundle.foliage, inst, sx, sy, sz);
  }
  const posLists = [trunk.pos, leaves.pos, foliage.pos].filter((p) => p.length > 0);
  if (posLists.length === 0) return [];
  const bounds = computePositionsBounds(posLists);
  compensateChunkWindShift(leaves.uv1, bounds.center[0], bounds.center[2]);
  compensateChunkWindShift(foliage.uv1, bounds.center[0], bounds.center[2]);
  return compileMergedScatterPrims(trunk, leaves, foliage, writer, scatterMatIdx, mats);
};

/** Coalesces static chunk scatter per LOD tier (using EXT_mesh_gpu_instancing for dense repeated tree species). */
export const appendCoalescedChunkScatter = (
  instances: readonly InstancedWorldProp[],
  chunkName: string,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierNodes: readonly [number, number, number],
  scatterMatIdx: number,
  mats: ScatterMatFactories,
  rootChildren?: number[],
): { readonly usesInstancing: boolean; readonly lod0Draws: number } => {
  if (instances.length === 0 || scatterMatIdx < 0) return { usesInstancing: false, lod0Draws: 0 };
  const { instancedGroups, coalesced } = rootChildren
    ? partitionScatterByCost(instances)
    : { instancedGroups: [], coalesced: instances };
  let lod0Draws = 0;
  for (const [asset, group] of instancedGroups) {
    lod0Draws += emitGpuInstancedGroup(
      asset,
      group,
      writer,
      meshes,
      nodes,
      rootChildren!,
      scatterMatIdx,
      mats,
    );
  }
  for (const tier of [0, 1, 2] as const) {
    const prims = buildTierScatterPrimitives(coalesced, tier, writer, scatterMatIdx, mats);
    if (prims.length === 0) continue;
    const meshIdx = meshes.push({ name: `${chunkName}_lod${tier}_scatter`, primitives: prims }) - 1;
    const nodeIdx = nodes.push({ name: `${chunkName}_LOD${tier}_scatter`, mesh: meshIdx }) - 1;
    const parent = nodes[tierNodes[tier]!]!;
    parent.children = parent.children ? [...parent.children, nodeIdx] : [nodeIdx];
    if (tier === 0) lod0Draws += prims.length;
  }
  return { usesInstancing: instancedGroups.length > 0, lod0Draws };
};
