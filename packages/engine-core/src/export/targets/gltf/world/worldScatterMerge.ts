import { WORLD_LATTICE_FIXTURE } from '../../../../../../../packages/library/sdk/spec/lightFixtures';
import type { GltfMesh, GltfNode, GltfPrimitive } from '../contract';
import {
  computePositionsBounds,
  relativeBoundsTransform,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { linearVertexColors } from '../../../../textures/vertexColor';
import type { PropGeometry } from './worldModelProp';
import {
  compilePropPrimitive,
  computeLocalPropBox,
  hasScatterGlow,
  instanceScale,
  samplePropSkyExposure,
  type ScatterMaterialSlots,
} from './worldScatter';
import type { PointExposureSampler } from './worldSkyExposure';
import { resolvePlacedPropBundle, type InstancedWorldProp } from './worldScatterBatch';
import { type CompiledPropModels } from './propBundle';
import {
  emitGpuInstancedGroup,
  emitScatterRoleNode,
  partitionScatterByCost,
  type ModelGroup,
} from './worldScatterInst';

interface MergedPartBuffers {
  readonly edge: number[];
  readonly st: number[];
  readonly pos: number[];
  readonly nrm: number[];
  readonly uv: number[];
  readonly roles: PropGeometry['roles'][number][];
  readonly uv1: number[];
  readonly col: number[];
  readonly idx: number[];
}

const createMergedBuffers = (): MergedPartBuffers => ({
  edge: [],
  st: [],
  pos: [],
  nrm: [],
  uv: [],
  roles: [],
  uv1: [],
  col: [],
  idx: [],
});

function appendFaces(dst: MergedPartBuffers, src: PropGeometry) {
  if (!src.faces && !dst.edge.length) return;
  while (dst.edge.length < dst.uv.length) {
    dst.edge.push(0);
    dst.st.push(0);
  }
  for (let i = 0; i < src.uvs.length; i++) {
    dst.edge.push(src.faces?.edge[i] ?? 0);
    dst.st.push(src.faces?.st[i] ?? 0);
  }
}
const appendPartInstance = (
  dst: MergedPartBuffers,
  src: PropGeometry,
  inst: InstancedWorldProp,
  sx: number,
  sy: number,
  sz: number,
  compiledModels: CompiledPropModels | undefined,
  skyExposure = 1,
): void => {
  appendFaces(dst, src);
  const baseV = dst.pos.length / 3;
  const [c, s] = [Math.cos(inst.rotationY), Math.sin(inst.rotationY)];
  const [tx, ty, tz] = inst.position;
  const [invSx, invSy, invSz] = [
    1 / Math.max(1e-4, sx),
    1 / Math.max(1e-4, sy),
    1 / Math.max(1e-4, sz),
  ];
  const box = inst.riseY ? computeLocalPropBox(inst, compiledModels) : undefined;
  const spanX = box ? (box[3] - box[0]) * sx : 0;
  const midX = box ? (box[0] + box[3]) * 0.5 * sx : 0;
  const slopeK = inst.riseY && spanX > 1e-4 ? inst.riseY / spanX : 0;
  const vCount = src.positions.length / 3;
  for (let v = 0; v < vCount; v += 1) {
    dst.roles.push(src.roles[v]!);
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
  ...(buf.edge.length ? { faces: { edge: buf.edge, st: buf.st } } : {}),
  positions: buf.pos,
  normals: buf.nrm,
  uvs: buf.uv,
  roles: buf.roles,
  colors: linearVertexColors(buf.col, 4),
  indices: buf.idx,
});

function* instanceDetails(instancedGroups: readonly ModelGroup[]) {
  for (const [, group, { detailFor }] of instancedGroups) {
    if (!detailFor) continue;
    for (const inst of group) {
      const detail = detailFor(inst);
      if (detail) yield [inst, detail] as const;
    }
  }
}

interface BoundedPrim {
  readonly primitive: GltfPrimitive;
  readonly bounds: PositionBounds;
}

interface MergedScatter {
  readonly solid?: BoundedPrim;
  readonly glow?: BoundedPrim;
  readonly lod2Glow?: BoundedPrim;
}

const scaleCoreForDistantLod = (geom: PropGeometry, scale: number): PropGeometry => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < geom.positions.length; i += 3) {
    for (let a = 0; a < 3; a += 1) {
      const v = geom.positions[i + a]!;
      if (v < min[a]!) min[a] = v;
      if (v > max[a]!) max[a] = v;
    }
  }
  if (!Number.isFinite(min[0])) return geom;
  const cx = (min[0] + max[0]) * 0.5;
  const cy = (min[1] + max[1]) * 0.5;
  const cz = (min[2] + max[2]) * 0.5;
  const positions = geom.positions.map((v, i) => {
    const c = i % 3 === 0 ? cx : i % 3 === 1 ? cy : cz;
    return c + (v - c) * scale;
  });
  return { ...geom, positions };
};

/**
 * One opaque draw for coalesced props and variant paint, plus one emissive draw for all glow faces.
 */
const compileMergedScatter = (
  coalesced: readonly InstancedWorldProp[],
  instancedGroups: readonly ModelGroup[],
  all: readonly InstancedWorldProp[],
  writer: GltfBinaryWriter,
  mats: ScatterMaterialSlots,
  compiledModels: CompiledPropModels | undefined,
  skyExposureSampler?: PointExposureSampler,
): MergedScatter => {
  const solid = createMergedBuffers();
  const glow = createMergedBuffers();
  const lod2Glow = createMergedBuffers();
  let hasLatticeGlow = false;
  const append = (dst: MergedPartBuffers, inst: InstancedWorldProp, geom: PropGeometry) => {
    const [sx, sy, sz] = instanceScale(inst);
    const skyExp = samplePropSkyExposure(inst, skyExposureSampler);
    appendPartInstance(dst, geom, inst, sx, sy, sz, compiledModels, skyExp);
  };
  for (const inst of coalesced) {
    append(solid, inst, resolvePlacedPropBundle(inst, compiledModels).solid);
  }
  for (const [inst, detail] of instanceDetails(instancedGroups)) append(solid, inst, detail);
  if (mats.emissive >= 0) {
    for (const inst of all) {
      const emissive = resolvePlacedPropBundle(inst, compiledModels).emissive;
      if (!emissive) continue;
      append(glow, inst, emissive);
      const isLattice = 'latticeFixture' in inst && inst.latticeFixture === true;
      if (isLattice) hasLatticeGlow = true;
      append(
        lod2Glow,
        inst,
        isLattice
          ? scaleCoreForDistantLod(emissive, WORLD_LATTICE_FIXTURE.lod2CoreScale)
          : emissive,
      );
    }
  }
  const compile = (buf: MergedPartBuffers, matIdx: number): BoundedPrim => {
    const bounds = computePositionsBounds([buf.pos]);
    return {
      primitive: compilePropPrimitive(
        writer,
        toPropGeometry(buf),
        mats.surface,
        matIdx,
        mats.tilePx,
        new Float32Array(buf.uv1),
        bounds,
      ),
      bounds,
    };
  };
  return {
    ...(solid.idx.length ? { solid: compile(solid, mats.solid) } : {}),
    ...(glow.idx.length && mats.emissive >= 0 ? { glow: compile(glow, mats.emissive) } : {}),
    ...(hasLatticeGlow && lod2Glow.idx.length && mats.emissive >= 0
      ? { lod2Glow: compile(lod2Glow, mats.emissive) }
      : {}),
  };
};

/** Tier nodes of the coalesced draws: solid props cast near shadows, glow never shadows its lamp. */
const emitMergedTier = (
  merged: MergedScatter,
  chunkName: string,
  tier: 0 | 1 | 2,
  parentBounds: PositionBounds,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  solidCastsShadow: boolean,
): readonly number[] => {
  const out: number[] = [];
  const base = `${chunkName}_LOD${tier}_scatter`;
  const mesh = `${chunkName}_lod${tier}_scatter`;
  if (merged.solid) {
    out.push(
      emitScatterRoleNode(
        base,
        mesh,
        merged.solid.primitive,
        meshes,
        nodes,
        solidCastsShadow && tier < 2,
        relativeBoundsTransform(merged.solid.bounds, parentBounds),
        tier,
      ),
    );
  }
  const tierGlow = tier === 2 ? (merged.lod2Glow ?? merged.glow) : merged.glow;
  if (tierGlow) {
    out.push(
      emitScatterRoleNode(
        `${base}_glow`,
        `${mesh}_glow`,
        tierGlow.primitive,
        meshes,
        nodes,
        false,
        relativeBoundsTransform(tierGlow.bounds, parentBounds),
        tier,
      ),
    );
  }
  return out;
};

const nodeBounds = (node: GltfNode): PositionBounds => ({
  center: node.translation ?? [0, 0, 0],
  halfExtent: node.scale ?? [1, 1, 1],
});

/** Coalesces custom village/POI props per LOD tier (using GPU instancing for dense repeats). */
export const appendCoalescedChunkScatter = (
  instances: readonly InstancedWorldProp[],
  chunkName: string,
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  nodes: GltfNode[],
  tierNodes: readonly [number, number, number],
  mats: ScatterMaterialSlots,
  compiledModels: CompiledPropModels | undefined,
  useInstancing = true,
  skyExposureSampler?: PointExposureSampler,
): { readonly usesInstancing: boolean; readonly lod0Draws: number } => {
  if (instances.length === 0 || mats.solid < 0) return { usesInstancing: false, lod0Draws: 0 };
  const hasGlow =
    mats.emissive >= 0 && instances.some((inst) => hasScatterGlow(inst, compiledModels));
  const { instancedGroups, coalesced } = useInstancing
    ? partitionScatterByCost(instances, compiledModels, hasGlow)
    : { instancedGroups: [], coalesced: instances };
  const tierParents: readonly [PositionBounds, PositionBounds, PositionBounds] = [
    nodeBounds(nodes[tierNodes[0]]!),
    nodeBounds(nodes[tierNodes[1]]!),
    nodeBounds(nodes[tierNodes[2]]!),
  ];
  const tierInstChildren: [number[], number[], number[]] = [[], [], []];
  let lod0Draws = 0;
  for (const group of instancedGroups) {
    const castsShadow = !hasScatterGlow(group[1][0]!, compiledModels);
    lod0Draws += emitGpuInstancedGroup(
      group,
      writer,
      meshes,
      nodes,
      tierInstChildren,
      tierParents,
      mats,
      castsShadow,
    );
  }
  const coalescedCastsShadow = !coalesced.some((inst) => hasScatterGlow(inst, compiledModels));
  // Each tier draws the same prop geometry. Keep tier-specific nodes and shadow flags.
  const merged = compileMergedScatter(
    coalesced,
    instancedGroups,
    instances,
    writer,
    mats,
    compiledModels,
    skyExposureSampler,
  );
  for (const tier of [0, 1, 2] as const) {
    const added = [
      ...tierInstChildren[tier],
      ...emitMergedTier(
        merged,
        chunkName,
        tier,
        tierParents[tier],
        meshes,
        nodes,
        coalescedCastsShadow,
      ),
    ];
    if (added.length === 0) continue;
    const parent = nodes[tierNodes[tier]]!;
    parent.children = parent.children ? [...parent.children, ...added] : added;
  }
  lod0Draws += (merged.solid ? 1 : 0) + (merged.glow ? 1 : 0);
  return { usesInstancing: instancedGroups.length > 0, lod0Draws };
};
