import type { WorldPropAsset } from '../../../../compiler/world/village';
import type { GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { quaternionFromEuler } from '../spatial';
import {
  attachUniformSkyExposure,
  compilePropBasePrimitive,
  instanceScale,
  type ScatterMaterialSlots,
} from './worldScatter';
import {
  resolvePropBundle,
  resolvePropVariant,
  type InstancedWorldProp,
} from './worldScatterBatch';

const COALESCE_VERT_BUDGET = 1_200;
const MIN_GPU_INSTANCE_COUNT = 3;

/**
 * Each instanced group costs a draw, so a chunk only spends them where they save the most. The
 * scatter of a chunk draws at most this many groups plus its merged opaque draw, and a chunk with
 * lamp glow gives one group up for its merged emissive draw.
 */
const MAX_INSTANCED_GROUPS = 10;

type AssetGroup = readonly [WorldPropAsset, readonly InstancedWorldProp[]];

const vertsOf = (asset: WorldPropAsset): number =>
  resolvePropBundle(asset).trunk.positions.length / 3;

/** Vertices a chunk stores less by drawing a group from one shared mesh. */
const vertsSaved = ([asset, group]: AssetGroup): number => vertsOf(asset) * (group.length - 1);

const exposureBucketOf = (exposure: number): 0 | 1 | 2 =>
  exposure <= 0.02 ? 0 : exposure >= 0.99 ? 2 : 1;

const groupKeyOf = (
  inst: InstancedWorldProp,
  exposureOf?: (inst: InstancedWorldProp) => number,
): string => {
  const bucket = exposureOf ? exposureBucketOf(exposureOf(inst)) : 2;
  return `${inst.asset}#${resolvePropVariant(inst)}@${bucket}`;
};

/** Splits off the repeated props worth a GPU-instanced draw of their own; the rest share one. */
export const partitionScatterByCost = (
  instances: readonly InstancedWorldProp[],
  hasGlow = false,
  exposureOf?: (inst: InstancedWorldProp) => number,
): {
  readonly instancedGroups: readonly AssetGroup[];
  readonly coalesced: readonly InstancedWorldProp[];
} => {
  const byKey = new Map<string, { asset: WorldPropAsset; list: InstancedWorldProp[] }>();
  for (const inst of instances) {
    if (inst.riseY) continue;
    const key = groupKeyOf(inst, exposureOf);
    const entry = byKey.get(key);
    if (entry) entry.list.push(inst);
    else byKey.set(key, { asset: inst.asset, list: [inst] });
  }
  const ranked = [...byKey]
    .filter(
      ([, { asset, list }]) =>
        list.length >= MIN_GPU_INSTANCE_COUNT &&
        vertsOf(asset) * list.length > COALESCE_VERT_BUDGET,
    )
    .sort(
      (a, b) =>
        vertsSaved([b[1].asset, b[1].list]) - vertsSaved([a[1].asset, a[1].list]) ||
        (a[0] < b[0] ? -1 : 1),
    )
    .slice(0, MAX_INSTANCED_GROUPS - (hasGlow ? 1 : 0));
  const drawn = new Set(ranked.map(([key]) => key));
  return {
    instancedGroups: ranked.map(([, { asset, list }]) => [asset, list] as const),
    coalesced: instances.filter((i) => Boolean(i.riseY) || !drawn.has(groupKeyOf(i, exposureOf))),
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

/**
 * Emits `EXT_mesh_gpu_instancing` LOD0/1/2 nodes of a group's opaque faces into their chunk tier
 * lists, sharing base geometry accessors across exposure splits of the same `(asset, variant)`.
 * Glow faces are not instanced: they join the chunk's single merged emissive draw.
 */
export const emitGpuInstancedGroup = (
  asset: WorldPropAsset,
  group: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierChildren: readonly [number[], number[], number[]],
  mats: ScatterMaterialSlots,
  skyExposure = 1,
  sharedPrimitives?: Map<string, GltfPrimitive>,
): number => {
  const variant = group.length > 0 ? resolvePropVariant(group[0]!) : 0;
  const geomKey = `${asset}#${variant}`;
  let basePrim = sharedPrimitives?.get(geomKey);
  if (!basePrim) {
    const { trunk } = resolvePropBundle(asset, variant);
    basePrim = compilePropBasePrimitive(writer, trunk, mats.solid);
    sharedPrimitives?.set(geomKey, basePrim);
  }
  const attributes = buildGroupAttributes(group, writer);
  const primitive = attachUniformSkyExposure(writer, basePrim, skyExposure);
  const bucket = exposureBucketOf(skyExposure);
  const baseTag = variant > 0 ? `${asset}_v${variant}` : asset;
  const tag = bucket < 2 ? `${baseTag}_e${bucket}` : baseTag;
  for (const tier of [0, 1, 2] as const) {
    const suffix = tier === 0 ? '' : `_LOD${tier}`;
    tierChildren[tier].push(
      emitInstancedRoleNode(
        `inst_${tag}${suffix}`,
        `scatter_${tag}${suffix}`,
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
