import type { WorldPropAsset } from '../../../../compiler/world/village';
import type { GltfMesh, GltfNode } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { quaternionFromEuler } from '../spatial';
import type { PropGeometry } from './worldPropVoxels';
import { compilePropPrimitive, instanceScale } from './worldScatter';
import { resolvePropBundle, type InstancedWorldProp } from './worldScatterBatch';

const COALESCE_VERT_BUDGET = 5_000;
const MIN_GPU_INSTANCE_COUNT = 4;

/** Splits dense repeated custom props (>=4 instances, >5k total verts) into GPU-instanced batches. */
export const partitionScatterByCost = (
  instances: readonly InstancedWorldProp[],
): {
  readonly instancedGroups: readonly (readonly [WorldPropAsset, readonly InstancedWorldProp[]])[];
  readonly coalesced: readonly InstancedWorldProp[];
} => {
  const byAsset = new Map<WorldPropAsset, InstancedWorldProp[]>();
  for (const inst of instances) {
    const list = byAsset.get(inst.asset);
    if (list) list.push(inst);
    else byAsset.set(inst.asset, [inst]);
  }
  const instancedGroups: [WorldPropAsset, InstancedWorldProp[]][] = [];
  const coalesced: InstancedWorldProp[] = [];
  for (const [asset, group] of byAsset) {
    const verts = resolvePropBundle(asset).trunk.positions.length / 3;
    if (group.length >= MIN_GPU_INSTANCE_COUNT && verts * group.length > COALESCE_VERT_BUDGET) {
      instancedGroups.push([asset, group]);
    } else {
      for (const inst of group) coalesced.push(inst);
    }
  }
  return { instancedGroups, coalesced };
};

const buildGroupAttributes = (group: readonly InstancedWorldProp[], writer: GltfBinaryWriter) => {
  const [tr, ro, sc]: [number[], number[], number[]] = [[], [], []];
  for (const inst of group) {
    const rq = quaternionFromEuler([0, (inst.rotationY * 180) / Math.PI, 0]);
    const [sx, sy, sz] = instanceScale(inst);
    tr.push(inst.position[0], inst.position[1], inst.position[2]);
    ro.push(rq[0], rq[1], rq[2], rq[3]);
    sc.push(sx, sy, sz);
  }
  return {
    TRANSLATION: writer.addFloatAccessor(tr, 3, false),
    ROTATION: writer.addFloatAccessor(ro, 4, false),
    SCALE: writer.addFloatAccessor(sc, 3, false),
  };
};

const emitInstancedRoleNode = (
  name: string,
  meshName: string,
  part: PropGeometry,
  attributes: {
    readonly TRANSLATION: number;
    readonly ROTATION: number;
    readonly SCALE: number;
  },
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  materialIdx: number,
  castShadow: boolean,
): number => {
  const prim = compilePropPrimitive(writer, part, materialIdx);
  const meshIdx =
    meshes.push({
      name: meshName,
      primitives: [prim],
      extras: { ashfoxRole: 'scatter_solid', ashfoxCastShadow: castShadow },
    }) - 1;
  return (
    nodes.push({
      name,
      mesh: meshIdx,
      extensions: { EXT_mesh_gpu_instancing: { attributes } },
      extras: { ashfoxRole: 'scatter_solid', ashfoxCastShadow: castShadow },
    }) - 1
  );
};

/** Emits `EXT_mesh_gpu_instancing` LOD0/1/2 nodes into their respective chunk tier lists. */
export const emitGpuInstancedGroup = (
  asset: WorldPropAsset,
  group: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierChildren: readonly [number[], number[], number[]],
  materialIdx: number,
): number => {
  const { trunk } = resolvePropBundle(asset);
  const attributes = buildGroupAttributes(group, writer);
  for (const tier of [0, 1, 2] as const) {
    const suffix = tier === 0 ? '' : `_LOD${tier}`;
    tierChildren[tier].push(
      emitInstancedRoleNode(
        `inst_${asset}${suffix}`,
        `scatter_${asset}${suffix}`,
        trunk,
        attributes,
        writer,
        meshes,
        nodes,
        materialIdx,
        tier < 2,
      ),
    );
  }
  return 1;
};
