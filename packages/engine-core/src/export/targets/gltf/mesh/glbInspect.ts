import type { GltfAccessor, GltfDocument, GltfNode, GltfPrimitive } from '../contract';
import { parseGlbContainer } from './glb';

export interface GlbSummary {
  readonly triangles: number;
  readonly vertices: number;
  readonly lods: readonly string[];
  readonly clips: readonly string[];
  readonly byteLength: number;
}

const nodeLodTier = (name: string | undefined): 0 | 1 | 2 | null => {
  if (!name) return null;
  if (/_lod1$/i.test(name)) return 1;
  if (/_lod2$/i.test(name)) return 2;
  return /_lod0$/i.test(name) ? 0 : null;
};

const primitiveCounts = (
  prim: GltfPrimitive,
  accessors: readonly GltfAccessor[],
): { readonly tris: number; readonly verts: number } => {
  const mode = prim.mode ?? 4;
  const posIdx = prim.attributes.POSITION;
  const verts = posIdx !== undefined ? (accessors[posIdx]?.count ?? 0) : 0;
  const idxOrPos = prim.indices ?? posIdx;
  const count = idxOrPos !== undefined ? (accessors[idxOrPos]?.count ?? 0) : 0;
  let tris = 0;
  if (mode === 4) tris = Math.floor(count / 3);
  else if (mode === 5 || mode === 6) tris = Math.max(0, count - 2);
  return { tris, verts };
};

const nodeInstances = (node: GltfNode, accessors: readonly GltfAccessor[]): number => {
  const ext = node.extensions as
    { EXT_mesh_gpu_instancing?: { attributes?: Record<string, number> } } | undefined;
  const attrs = ext?.EXT_mesh_gpu_instancing?.attributes;
  if (!attrs) return 1;
  const firstIdx = attrs.TRANSLATION ?? Object.values(attrs)[0];
  return firstIdx !== undefined ? Math.max(1, accessors[firstIdx]?.count ?? 1) : 1;
};

const collectExplicitTiers = (nodes: readonly GltfNode[]): Map<number, 0 | 1 | 2> => {
  const explicitTiers = new Map<number, 0 | 1 | 2>();
  nodes.forEach((node, idx) => {
    const tier = nodeLodTier(node.name);
    if (tier !== null) explicitTiers.set(idx, tier);
    const lodIds = node.extensions?.MSFT_lod?.ids;
    if (!lodIds) return;
    if (!explicitTiers.has(idx)) explicitTiers.set(idx, 0);
    lodIds.forEach((targetIdx, pos) => {
      if (!explicitTiers.has(targetIdx)) explicitTiers.set(targetIdx, pos === 0 ? 1 : 2);
    });
  });
  return explicitTiers;
};

const accumulateNodeMesh = (
  node: GltfNode,
  tier: 0 | 1 | 2,
  gltf: Partial<GltfDocument>,
  trianglesByTier: number[],
  verticesByTier: number[],
): void => {
  if (node.mesh === undefined) return;
  const accessors = gltf.accessors ?? [];
  const meshes = gltf.meshes ?? [];
  const instances = nodeInstances(node, accessors);
  for (const prim of meshes[node.mesh]?.primitives ?? []) {
    const { tris, verts } = primitiveCounts(prim, accessors);
    trianglesByTier[tier]! += tris * instances;
    verticesByTier[tier]! += verts * instances;
  }
};

interface NodeTraverseState {
  readonly gltf: Partial<GltfDocument>;
  readonly nodes: readonly GltfNode[];
  readonly explicitTiers: ReadonlyMap<number, 0 | 1 | 2>;
  readonly visited: Set<number>;
  readonly trianglesByTier: number[];
  readonly verticesByTier: number[];
  readonly hasTier: boolean[];
}

const visitGlbNode = (s: NodeTraverseState, idx: number, inheritedTier: 0 | 1 | 2): void => {
  if (s.visited.has(idx)) return;
  const node = s.nodes[idx];
  if (!node) return;
  s.visited.add(idx);
  const tier = s.explicitTiers.get(idx) ?? inheritedTier;
  if (s.explicitTiers.has(idx)) s.hasTier[tier] = true;
  accumulateNodeMesh(node, tier, s.gltf, s.trianglesByTier, s.verticesByTier);
  for (const child of node.children ?? []) visitGlbNode(s, child, tier);
  for (const lodIdx of node.extensions?.MSFT_lod?.ids ?? []) visitGlbNode(s, lodIdx, tier);
};

const traverseGlbNodes = (
  gltf: Partial<GltfDocument>,
  nodes: readonly GltfNode[],
  explicitTiers: ReadonlyMap<number, 0 | 1 | 2>,
) => {
  const s: NodeTraverseState = {
    gltf,
    nodes,
    explicitTiers,
    visited: new Set<number>(),
    trianglesByTier: [0, 0, 0],
    verticesByTier: [0, 0, 0],
    hasTier: [false, false, false],
  };
  const roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? nodes.map((_, idx) => idx);
  for (const rootIdx of roots) visitGlbNode(s, rootIdx, explicitTiers.get(rootIdx) ?? 0);
  nodes.forEach((_, idx) => {
    if (!s.visited.has(idx) && explicitTiers.has(idx))
      visitGlbNode(s, idx, explicitTiers.get(idx)!);
  });
  return s;
};

/** Inspects a GLB binary to extract LOD0 triangle/vertex counts, LOD tiers, and animation clips. */
export const inspectGlbSummary = (bytes: Uint8Array): GlbSummary => {
  const parsed = parseGlbContainer<Partial<GltfDocument>>(bytes);
  if (!parsed) throw new Error('Invalid GLB container');
  const gltf = parsed.gltf;
  const nodes = gltf.nodes ?? [];
  const clips = (gltf.animations ?? [])
    .map((clip) => clip.name)
    .filter((n): n is string => Boolean(n));
  const explicitTiers = collectExplicitTiers(nodes);
  const { trianglesByTier, verticesByTier, hasTier } = traverseGlbNodes(gltf, nodes, explicitTiers);
  return {
    triangles: trianglesByTier[0]!,
    vertices: verticesByTier[0]!,
    lods: [0, 1, 2].filter((tier) => hasTier[tier]).map((tier) => `LOD${tier}`),
    clips,
    byteLength: bytes.byteLength,
  };
};
