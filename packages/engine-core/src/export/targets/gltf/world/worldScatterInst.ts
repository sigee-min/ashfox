import { rotateVec3ByQuat } from '../../../../animation/quat';
import type { GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import { computePositionsBounds, type GltfBinaryWriter, type PositionBounds } from '../mesh/binary';
import { canonicalQuaternionFromEuler } from '../../../../model/transform';
import {
  compilePropPrimitive,
  instanceScale,
  uniformSkyExposureUv1,
  type ScatterMaterialSlots,
} from './worldScatter';
import {
  instancedPropParts,
  placedPropModelId,
  resolvePlacedPropBundle,
  type InstancedWorldProp,
} from './worldScatterBatch';
import { type CompiledPropModels } from './propBundle';
import type { ModelPropBundle, PropGeometry } from './worldModelProp';
import { splitInstancedPropPaint } from './worldScatterPaint';

const COALESCE_VERT_BUDGET = 1_200;
const MIN_GPU_INSTANCE_COUNT = 3;

/**
 * Each instanced group costs a draw, so a chunk only spends them where they save the most. The
 * scatter of a chunk draws at most this many groups plus its merged opaque draw, and a chunk with
 * lamp glow gives one group up for its merged emissive draw.
 */
const MAX_INSTANCED_GROUPS = 10;

type Placements = readonly [string, readonly InstancedWorldProp[]];
interface GroupGeometry {
  readonly solid: PropGeometry;
  readonly detailFor?: (inst: InstancedWorldProp) => PropGeometry | undefined;
}
export type ModelGroup = readonly [...Placements, GroupGeometry];

// Ground and water contact vary by placement. Keep only common triangles in the instanced draw.
function splitGroup(
  [id, group]: Placements,
  models: CompiledPropModels | undefined,
): ModelGroup | undefined {
  const parts = instancedPropParts(group[0]!, models);
  if (parts) {
    const geometry: GroupGeometry = {
      solid: parts.solid,
      detailFor: (inst) => parts.paintByModel.get(placedPropModelId(inst, models)),
    };
    return [id, group, geometry];
  }
  const first = resolvePlacedPropBundle(group[0]!, models);
  if (!('bundle' in group[0]!)) return [id, group, first];
  const variants = new Map<ModelPropBundle, PropGeometry>();
  for (const inst of group) {
    const bundle = resolvePlacedPropBundle(inst, models);
    variants.set(bundle, bundle.solid);
  }
  if (variants.size === 1) return [id, group, first];
  const split = splitInstancedPropPaint(variants);
  if (!split) return undefined;
  const geometry: GroupGeometry = {
    solid: split.solid,
    detailFor: (inst) => split.paintByModel.get(resolvePlacedPropBundle(inst, models)),
  };
  return [id, group, geometry];
}

const vertsOf = ([, group]: Placements, models: CompiledPropModels | undefined): number =>
  (instancedPropParts(group[0]!, models)?.solid ?? resolvePlacedPropBundle(group[0]!, models).solid)
    .positions.length / 3;

const vertsSaved = ([, group, { solid }]: ModelGroup): number =>
  (solid.positions.length / 3) * (group.length - 1);

/** Splits off the repeated props worth a GPU-instanced draw of their own; the rest share one. */
export const partitionScatterByCost = (
  instances: readonly InstancedWorldProp[],
  compiledModels: CompiledPropModels | undefined,
  hasGlow = false,
): {
  readonly instancedGroups: readonly ModelGroup[];
  readonly coalesced: readonly InstancedWorldProp[];
} => {
  const byModel = groupPlacements(instances, compiledModels);
  const ranked = [...byModel]
    .filter(
      (entry) =>
        entry[1].length >= MIN_GPU_INSTANCE_COUNT &&
        vertsOf(entry, compiledModels) * entry[1].length > COALESCE_VERT_BUDGET,
    )
    .map((entry) => splitGroup(entry, compiledModels))
    .filter((entry): entry is ModelGroup => entry !== undefined)
    .sort((a, b) => vertsSaved(b) - vertsSaved(a) || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_INSTANCED_GROUPS - (hasGlow ? 1 : 0));
  const drawn = new Set(ranked.flatMap(([, group]) => group));
  return {
    instancedGroups: ranked,
    coalesced: instances.filter((inst) => !drawn.has(inst)),
  };
};

const buildGroupTierAttributes = (
  group: readonly InstancedWorldProp[],
  bounds: PositionBounds,
  parent: PositionBounds,
  rotationAcc: number,
  rotations: readonly (readonly [number, number, number, number])[],
  writer: GltfBinaryWriter,
) => {
  const [tr, sc]: [number[], number[]] = [[], []];
  const [pt, ps] = [parent.center, parent.halfExtent];
  for (let i = 0; i < group.length; i += 1) {
    const inst = group[i]!;
    const rawS = instanceScale(inst);
    const [sx, sy, sz] = [rawS[0] / ps[0], rawS[1] / ps[1], rawS[2] / ps[2]];
    const d = rotateVec3ByQuat(
      [sx * bounds.center[0], sy * bounds.center[1], sz * bounds.center[2]],
      rotations[i]!,
      'quantized',
    );
    tr.push(
      (inst.position[0] - pt[0]) / ps[0] + d[0],
      (inst.position[1] - pt[1]) / ps[1] + d[1],
      (inst.position[2] - pt[2]) / ps[2] + d[2],
    );
    sc.push(sx * bounds.halfExtent[0], sy * bounds.halfExtent[1], sz * bounds.halfExtent[2]);
  }
  return {
    TRANSLATION: writer.addFloatAccessor(tr, 3, false),
    ROTATION: rotationAcc,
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
 * lists. Glow faces are not instanced: they join the chunk's single merged emissive draw.
 */
export const emitGpuInstancedGroup = (
  [modelId, group, { solid }]: ModelGroup,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierChildren: readonly [number[], number[], number[]],
  tierParents: readonly [PositionBounds, PositionBounds, PositionBounds],
  mats: ScatterMaterialSlots,
): number => {
  const bounds = computePositionsBounds([solid.positions]);
  const rotations = group.map((inst) =>
    canonicalQuaternionFromEuler([0, (inst.rotationY * 180) / Math.PI, 0]),
  );
  const rotationAcc = writer.addFloatAccessor(
    rotations.flatMap((q) => [q[0], q[1], q[2], q[3]]),
    4,
    false,
  );
  // The pre-wetness stream is unchanged; each SDK binds an instance-local roof mask at stream-in.
  const primitive = compilePropPrimitive(
    writer,
    solid,
    mats.surface,
    mats.solid,
    uniformSkyExposureUv1(solid.positions.length / 3, 0),
    bounds,
  );
  for (const tier of [0, 1, 2] as const) {
    const suffix = tier === 0 ? '' : `_LOD${tier}`;
    tierChildren[tier].push(
      emitInstancedRoleNode(
        `inst_${modelId}${suffix}`,
        `scatter_${modelId}${suffix}`,
        primitive,
        buildGroupTierAttributes(group, bounds, tierParents[tier], rotationAcc, rotations, writer),
        meshes,
        nodes,
        tier < 2,
      ),
    );
  }
  return 1;
};

function groupPlacements(
  instances: readonly InstancedWorldProp[],
  compiledModels: CompiledPropModels | undefined,
) {
  const byModel = new Map<string, InstancedWorldProp[]>();
  for (const inst of instances) {
    if (inst.riseY) continue;
    const modelId = instancedPropParts(inst, compiledModels)
      ? inst.asset
      : placedPropModelId(inst, compiledModels);
    const group = byModel.get(modelId);
    if (group) group.push(inst);
    else byModel.set(modelId, [inst]);
  }
  return byModel;
}
