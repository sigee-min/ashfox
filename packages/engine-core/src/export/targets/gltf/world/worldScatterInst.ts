import type { WorldPropAsset } from '../../../../compiler/world/village';
import type { GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { quaternionFromEuler } from '../spatial';
import { compilePropPrimitive, instanceScale } from './worldScatter';
import { resolvePropBundle, type InstancedWorldProp } from './worldScatterBatch';

const COALESCE_VERT_BUDGET = 1_200;
const MIN_GPU_INSTANCE_COUNT = 3;

/** Each instanced group costs a draw, so a chunk only spends them where they save the most. */
const MAX_INSTANCED_GROUPS = 10;

type AssetGroup = readonly [WorldPropAsset, readonly InstancedWorldProp[]];

const vertsOf = (asset: WorldPropAsset): number =>
  resolvePropBundle(asset).trunk.positions.length / 3;

/** Vertices a chunk stores less by drawing a group from one shared mesh. */
const vertsSaved = ([asset, group]: AssetGroup): number => vertsOf(asset) * (group.length - 1);

/** Splits off the repeated props worth a GPU-instanced draw of their own; the rest share one. */
export const partitionScatterByCost = (
  instances: readonly InstancedWorldProp[],
): {
  readonly instancedGroups: readonly AssetGroup[];
  readonly coalesced: readonly InstancedWorldProp[];
} => {
  const byAsset = new Map<WorldPropAsset, InstancedWorldProp[]>();
  for (const inst of instances) {
    if (inst.riseY) continue;
    const list = byAsset.get(inst.asset);
    if (list) list.push(inst);
    else byAsset.set(inst.asset, [inst]);
  }
  const instancedGroups = [...byAsset]
    .filter(
      ([asset, group]) =>
        group.length >= MIN_GPU_INSTANCE_COUNT &&
        vertsOf(asset) * group.length > COALESCE_VERT_BUDGET,
    )
    .sort((a, b) => vertsSaved(b) - vertsSaved(a) || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_INSTANCED_GROUPS);
  const drawn = new Set(instancedGroups.map(([asset]) => asset));
  return {
    instancedGroups,
    coalesced: instances.filter((i) => Boolean(i.riseY) || !drawn.has(i.asset)),
  };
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
  primitive: GltfPrimitive,
  attributes: {
    readonly TRANSLATION: number;
    readonly ROTATION: number;
    readonly SCALE: number;
  },
  meshes: GltfMesh[],
  nodes: GltfNode[],
  castShadow: boolean,
): number => {
  const meshIdx =
    meshes.push({
      name: meshName,
      primitives: [primitive],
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
  const primitive = compilePropPrimitive(writer, trunk, materialIdx);
  for (const tier of [0, 1, 2] as const) {
    const suffix = tier === 0 ? '' : `_LOD${tier}`;
    tierChildren[tier].push(
      emitInstancedRoleNode(
        `inst_${asset}${suffix}`,
        `scatter_${asset}${suffix}`,
        primitive,
        attributes,
        meshes,
        nodes,
        tier < 2,
      ),
    );
  }
  return 1;
};
