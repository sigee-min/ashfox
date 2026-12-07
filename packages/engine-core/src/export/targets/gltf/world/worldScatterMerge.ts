import type { GltfMesh, GltfNode } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { linearVertexColors } from '../../../../textures/vertexColor';
import type { PropGeometry } from './worldPropVoxels';
import { compilePropPrimitive, instanceScale } from './worldScatter';
import { resolvePropBundle, type InstancedWorldProp } from './worldScatterBatch';
import { emitGpuInstancedGroup, partitionScatterByCost } from './worldScatterInst';

interface MergedPartBuffers {
  readonly pos: number[];
  readonly nrm: number[];
  readonly uv: number[];
  readonly col: number[];
  readonly idx: number[];
}

const createMergedBuffers = (): MergedPartBuffers => ({
  pos: [],
  nrm: [],
  uv: [],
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
): void => {
  const baseV = dst.pos.length / 3;
  const [c, s] = [Math.cos(inst.rotationY), Math.sin(inst.rotationY)];
  const [tx, ty, tz] = inst.position;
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
  }
  for (let i = 0; i < src.uvs.length; i += 1) dst.uv.push(src.uvs[i]!);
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
  buf: MergedPartBuffers,
  materialIdx: number,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  castShadow: boolean,
  tier: 0 | 1 | 2,
): number => {
  const prim = compilePropPrimitive(writer, toPropGeometry(buf), materialIdx);
  const meshIdx =
    meshes.push({
      name: meshName,
      primitives: [prim],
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

const emitTierScatterNodes = (
  instances: readonly InstancedWorldProp[],
  tier: 0 | 1 | 2,
  chunkName: string,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  scatterMatIdx: number,
): number[] => {
  const solid = createMergedBuffers();
  for (const inst of instances) {
    const bundle = resolvePropBundle(inst.asset);
    const [sx, sy, sz] = instanceScale(inst);
    appendPartInstance(solid, bundle.trunk, inst, sx, sy, sz);
  }
  if (solid.idx.length === 0) return [];
  return [
    emitSolidScatterNode(
      `${chunkName}_LOD${tier}_scatter`,
      `${chunkName}_lod${tier}_scatter`,
      solid,
      scatterMatIdx,
      writer,
      meshes,
      nodes,
      tier < 2,
      tier,
    ),
  ];
};

/** Coalesces custom village/POI props per LOD tier (using GPU instancing for dense repeats). */
export const appendCoalescedChunkScatter = (
  instances: readonly InstancedWorldProp[],
  chunkName: string,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierNodes: readonly [number, number, number],
  scatterMatIdx: number,
  useInstancing = true,
): { readonly usesInstancing: boolean; readonly lod0Draws: number } => {
  if (instances.length === 0 || scatterMatIdx < 0) return { usesInstancing: false, lod0Draws: 0 };
  const { instancedGroups, coalesced } = useInstancing
    ? partitionScatterByCost(instances)
    : { instancedGroups: [], coalesced: instances };
  const tierInstChildren: [number[], number[], number[]] = [[], [], []];
  let lod0Draws = 0;
  for (const [asset, group] of instancedGroups) {
    lod0Draws += emitGpuInstancedGroup(
      asset,
      group,
      writer,
      meshes,
      nodes,
      tierInstChildren,
      scatterMatIdx,
    );
  }
  for (const tier of [0, 1, 2] as const) {
    const coalescedKids = emitTierScatterNodes(
      coalesced,
      tier,
      chunkName,
      writer,
      meshes,
      nodes,
      scatterMatIdx,
    );
    const added = [...tierInstChildren[tier]!, ...coalescedKids];
    if (added.length === 0) continue;
    const parent = nodes[tierNodes[tier]!]!;
    parent.children = parent.children ? [...parent.children, ...added] : added;
    if (tier === 0) lod0Draws += coalescedKids.length;
  }
  return { usesInstancing: instancedGroups.length > 0, lod0Draws };
};
