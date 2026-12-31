import { readPngBytesDimensions } from '../raster/pngDecode';
import { parseGlbContainer } from '../../export/targets/gltf/mesh/glb';
import type { StructureAuditProfile } from '../../compiler/structure/contract';
import {
  describeLodMandatory,
  lod1Allowance,
  type LodMandatory,
  type ModelBudget,
} from '../../model/compiled';
import type { AuditSuggestedFix } from '@ashfox/internal-contracts';

type GlbPerformanceKind = ModelBudget['kind'] | 'structure' | 'tree';

export interface GlbPerformanceMetrics {
  readonly glbBytes: number;
  readonly drawCalls: number;
  readonly triangles: number;
  readonly lod1Triangles: number;
  readonly lod2Triangles: number;
  readonly lod2DrawCalls: number;
  readonly hasLod1: boolean;
  readonly hasLod2: boolean;
  readonly skinned: boolean;
  readonly textureCount: number;
  readonly materialCount: number;
  readonly samplerCount: number;
  readonly estimatedVramBytes: number;
  readonly unquantizedPrimitives: number;
  readonly extensionsUsed: readonly string[];
}

export type GlbPerformanceBudget =
  ModelBudget | (PerformanceLimits & { readonly kind: 'structure' | 'tree' });

interface PerformanceLimits {
  readonly kind: GlbPerformanceKind;
  readonly maxDrawCalls: number;
  readonly maxTriangles: number;
  readonly maxGlbBytes: number;
  readonly maxLod1Ratio: number;
  readonly requiredLod2DrawCalls: 1;
}

interface GlbPerformanceViolation {
  readonly metric:
    | 'drawCalls'
    | 'triangles'
    | 'glbBytes'
    | 'estimatedVramBytes'
    | 'unresolvedImages'
    | 'lod1Triangles'
    | 'lod1Ratio'
    | 'skinned'
    | 'lod2Triangles'
    | 'lod2DrawCalls'
    | 'unquantizedPrimitives';
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

export interface GlbPerformanceReport {
  readonly kind: GlbPerformanceKind;
  readonly passed: boolean;
  readonly metrics: GlbPerformanceMetrics;
  readonly budget: PerformanceLimits & {
    readonly maxEstimatedVramBytes?: number;
    readonly minExtent?: number;
    readonly minJoints?: number;
    readonly maxLod2Triangles?: number;
    readonly maxLod1Triangles?: number;
    readonly lod1Mandatory?: LodMandatory;
  };
  readonly violations: readonly GlbPerformanceViolation[];
}

interface GlbPerformanceOptions {
  readonly externalImages?:
    ReadonlyMap<string, Uint8Array> | ((uri: string) => Uint8Array | undefined);
}

interface ParsedGltf {
  readonly extensionsUsed?: readonly string[];
  readonly scene?: number;
  readonly scenes?: readonly { readonly nodes?: readonly number[] }[];
  readonly nodes?: readonly {
    readonly name?: string;
    readonly extras?: {
      readonly ashfoxTier?: number;
      readonly ashfoxRole?: string;
      readonly ashfoxMandatory?: LodMandatory;
    };
    readonly mesh?: number;
    readonly skin?: number;
    readonly children?: readonly number[];
    readonly extensions?: {
      readonly EXT_mesh_gpu_instancing?: { readonly attributes?: Readonly<Record<string, number>> };
    };
  }[];
  readonly meshes?: readonly {
    readonly primitives?: readonly {
      readonly attributes?: Readonly<Record<string, number>>;
      readonly indices?: number;
      readonly mode?: number;
    }[];
  }[];
  readonly accessors?: readonly {
    readonly bufferView?: number;
    readonly count?: number;
    readonly componentType?: number;
  }[];
  readonly bufferViews?: readonly {
    readonly buffer?: number;
    readonly byteOffset?: number;
    readonly byteLength: number;
    readonly target?: number;
  }[];
  readonly images?: readonly {
    readonly bufferView?: number;
    readonly uri?: string;
  }[];
  readonly textures?: readonly { readonly source?: number }[];
  readonly materials?: readonly unknown[];
  readonly samplers?: readonly unknown[];
}

type ParsedNode = NonNullable<ParsedGltf['nodes']>[number];
type ParsedAccessor = NonNullable<ParsedGltf['accessors']>[number];
type ParsedPrimitive = NonNullable<NonNullable<ParsedGltf['meshes']>[number]['primitives']>[number];

const readGlbOrThrow = (bytes: Uint8Array) => {
  const parsed = parseGlbContainer<ParsedGltf>(bytes);
  if (!parsed) throw new Error('Invalid GLB: bad magic, version, or chunk layout.');
  return parsed;
};

const resolveImageBytes = (
  image: { readonly bufferView?: number; readonly uri?: string },
  views: NonNullable<ParsedGltf['bufferViews']>,
  binChunk: Uint8Array | undefined,
  options?: GlbPerformanceOptions,
): Uint8Array | undefined => {
  if (image.bufferView !== undefined && binChunk) {
    const bv = views[image.bufferView];
    if (!bv || (bv.buffer !== undefined && bv.buffer !== 0)) return undefined;
    const start = bv.byteOffset ?? 0;
    if (start < 0 || start + bv.byteLength > binChunk.byteLength) return undefined;
    return binChunk.subarray(start, start + bv.byteLength);
  }
  if (!image.uri || !options?.externalImages) return undefined;
  return typeof options.externalImages === 'function'
    ? options.externalImages(image.uri)
    : options.externalImages.get(image.uri);
};

const collectAccessorIds = (gltf: ParsedGltf): number[] => {
  const ids: number[] = [];
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      if (prim.indices !== undefined) ids.push(prim.indices);
      ids.push(...Object.values(prim.attributes ?? {}));
    }
  }
  for (const node of gltf.nodes ?? []) {
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (attrs) ids.push(...Object.values(attrs));
  }
  return ids;
};

const collectGeometryViews = (gltf: ParsedGltf): Set<number> => {
  const geoViews = new Set<number>();
  const accessors = gltf.accessors ?? [];
  (gltf.bufferViews ?? []).forEach((bv, idx) => {
    if (bv.target === 34962 || bv.target === 34963) geoViews.add(idx);
  });
  for (const idx of collectAccessorIds(gltf)) {
    const bv = accessors[idx]?.bufferView;
    if (bv !== undefined) geoViews.add(bv);
  }
  return geoViews;
};

const estimateResidency = (
  gltf: ParsedGltf,
  binChunk: Uint8Array | undefined,
  options?: GlbPerformanceOptions,
) => {
  const views = gltf.bufferViews ?? [];
  let imageVram = 0;
  let unresolvedImages = (gltf.textures ?? []).filter(
    (t) => t.source === undefined || !gltf.images?.[t.source],
  ).length;
  for (const image of gltf.images ?? []) {
    const imgBytes = resolveImageBytes(image, views, binChunk, options);
    const dims = imgBytes ? readPngBytesDimensions(imgBytes) : null;
    if (dims) imageVram += dims.width * dims.height * 4 * 1.33;
    else unresolvedImages++;
  }
  let vboBytes = 0;
  for (const bvIdx of collectGeometryViews(gltf)) vboBytes += views[bvIdx]?.byteLength ?? 0;
  return {
    estimatedVramBytes: Math.round(imageVram + vboBytes),
    unresolvedImages,
  };
};

const primitiveTriangles = (
  prim: ParsedPrimitive,
  accessors: readonly ParsedAccessor[],
): number => {
  const mode = prim.mode ?? 4;
  const idxOrPos = prim.indices ?? prim.attributes?.POSITION;
  const count = idxOrPos !== undefined ? (accessors[idxOrPos]?.count ?? 0) : 0;
  if (mode === 4) return Math.floor(count / 3);
  return mode === 5 || mode === 6 ? Math.max(0, count - 2) : 0;
};

const readExplicitNodeTier = (node: ParsedNode): 0 | 1 | 2 | undefined => {
  const rawTier = node.extras?.ashfoxTier;
  return rawTier === 0 || rawTier === 1 || rawTier === 2 ? rawTier : undefined;
};

const assignNodeTiers = (nodes: readonly ParsedNode[]): Map<number, 0 | 1 | 2> => {
  const tiers = new Map<number, 0 | 1 | 2>();
  nodes.forEach((node, idx) => {
    const explicit = readExplicitNodeTier(node);
    if (explicit !== undefined) tiers.set(idx, explicit);
  });
  return tiers;
};

const nodeInstanceCount = (node: ParsedNode, accessors: readonly ParsedAccessor[]): number => {
  const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
  if (!attrs) return 1;
  const firstIdx = attrs.TRANSLATION ?? Object.values(attrs)[0];
  return firstIdx !== undefined ? Math.max(1, accessors[firstIdx]?.count ?? 1) : 1;
};

interface LodCtx {
  readonly nodes: readonly ParsedNode[];
  readonly meshes: NonNullable<ParsedGltf['meshes']>;
  readonly accessors: readonly ParsedAccessor[];
  readonly explicitTiers: ReadonlyMap<number, 0 | 1 | 2>;
  readonly visited: Set<number>;
  readonly drawCalls: number[];
  readonly triangles: number[];
  readonly hasLod: boolean[];
  readonly lod1Geometry: Map<string, number>;
  readonly leafTriangles: number[];
  skinned: boolean;
}

const visitLodNode = (ctx: LodCtx, idx: number, inheritedTier: 0 | 1 | 2): void => {
  if (ctx.visited.has(idx)) return;
  const node = ctx.nodes[idx];
  if (!node) return;
  ctx.visited.add(idx);
  const tier = ctx.explicitTiers.get(idx) ?? inheritedTier;
  ctx.hasLod[tier] = true;
  if (tier === 0 && node.skin !== undefined) ctx.skinned = true;
  if (node.mesh !== undefined) {
    const prims = ctx.meshes[node.mesh]?.primitives ?? [];
    const instances = nodeInstanceCount(node, ctx.accessors);
    const tris = prims.reduce((sum, p) => sum + primitiveTriangles(p, ctx.accessors), 0);
    ctx.drawCalls[tier] += prims.length;
    const triangles = tris * instances;
    ctx.triangles[tier] += triangles;
    if (node.extras?.ashfoxRole === 'leaf_block') ctx.leafTriangles[tier] += triangles;
    if (tier === 1 && triangles) {
      const role =
        node.extras?.ashfoxRole === 'structure_shell'
          ? 'exterior shell'
          : node.extras?.ashfoxRole === 'leaf_block'
            ? 'foliage'
            : 'props';
      ctx.lod1Geometry.set(role, (ctx.lod1Geometry.get(role) ?? 0) + triangles);
    }
  }
  for (const child of node.children ?? []) visitLodNode(ctx, child, tier);
};

export const collectLodStats = (gltf: ParsedGltf): LodCtx => {
  const nodes = gltf.nodes ?? [];
  const explicitTiers = assignNodeTiers(nodes);
  const ctx: LodCtx = {
    nodes,
    meshes: gltf.meshes ?? [],
    accessors: gltf.accessors ?? [],
    explicitTiers,
    visited: new Set(),
    drawCalls: [0, 0, 0],
    triangles: [0, 0, 0],
    lod1Geometry: new Map(),
    leafTriangles: [0, 0, 0],
    hasLod: [false, false, false],
    skinned: false,
  };
  const roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? nodes.map((_, i) => i);
  for (const rootIdx of roots) visitLodNode(ctx, rootIdx, explicitTiers.get(rootIdx) ?? 0);
  nodes.forEach((_, i) => {
    if (!ctx.visited.has(i) && explicitTiers.has(i)) visitLodNode(ctx, i, explicitTiers.get(i)!);
  });
  return ctx;
};

const QUANTIZED_STREAM_ATTRS = ['POSITION', 'NORMAL', 'TANGENT', 'TEXCOORD_0'] as const;

const countUnquantizedPrimitives = (gltf: ParsedGltf): number => {
  const accs = gltf.accessors ?? [];
  let badPrims = 0;
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const attrs = prim.attributes ?? {};
      const hasFloat = QUANTIZED_STREAM_ATTRS.some((k) => {
        const idx = attrs[k];
        return idx !== undefined && accs[idx]?.componentType === 5126;
      });
      if (hasFloat) badPrims += 1;
    }
  }
  return badPrims;
};

/** Inspect a compiled GLB byte buffer and return draw calls, triangles, LODs, and VRAM. */
export const inspectGlbPerformance = (
  bytes: Uint8Array,
  options?: GlbPerformanceOptions,
): GlbPerformanceMetrics => readPerformance(bytes, options).metrics;

const readPerformance = (bytes: Uint8Array, options?: GlbPerformanceOptions) => {
  const { gltf, binChunk } = readGlbOrThrow(bytes);
  const stats = collectLodStats(gltf);
  const { estimatedVramBytes, unresolvedImages } = estimateResidency(gltf, binChunk, options);
  const metrics: GlbPerformanceMetrics = {
    glbBytes: bytes.byteLength,
    drawCalls: stats.drawCalls[0]!,
    triangles: stats.triangles[0]!,
    lod1Triangles: stats.triangles[1]!,
    lod2Triangles: stats.triangles[2]!,
    lod2DrawCalls: stats.drawCalls[2]!,
    hasLod1: stats.hasLod[1]!,
    hasLod2: stats.hasLod[2]!,
    skinned: stats.skinned,
    textureCount: gltf.textures ? gltf.textures.length : (gltf.images?.length ?? 0),
    materialCount: gltf.materials?.length ?? 0,
    samplerCount: gltf.samplers?.length ?? 0,
    estimatedVramBytes,
    unquantizedPrimitives: countUnquantizedPrimitives(gltf),
    extensionsUsed: [...(gltf.extensionsUsed ?? [])],
  };
  const mandatory = gltf.nodes?.find((n) => n.extras?.ashfoxTier === 1)?.extras?.ashfoxMandatory;
  const leaves = stats.leafTriangles;
  return { metrics, unresolvedImages, geometry: stats.lod1Geometry, leaves, mandatory };
};

export const structurePerformanceBudget = (
  profile: StructureAuditProfile | undefined,
): GlbPerformanceBudget => ({
  kind: profile === 'tree' ? 'tree' : 'structure',
  maxDrawCalls: 18,
  maxTriangles: 55000,
  maxGlbBytes: 6 * 1024 * 1024,
  // Tree crowns cannot greedy-merge like walls.
  maxLod1Ratio: profile === 'tree' ? 0.6 : 0.25,
  requiredLod2DrawCalls: 1,
});

const buildPerfSuggestedFix = (
  metric: GlbPerformanceViolation['metric'],
  actual: number,
  limit: number,
  kind: GlbPerformanceKind,
): AuditSuggestedFix => {
  if (metric === 'drawCalls') {
    return {
      target: kind,
      field: 'materials',
      hint: `Merge materials or enable shared atlas batching to reduce drawCalls from ${actual} to <= ${limit}.`,
    };
  }
  if (metric === 'triangles') {
    return {
      target: kind,
      field: 'geometry',
      hint: `Reduce primitive subdivision or hidden faces to cut triangles from ${actual} to <= ${limit}.`,
    };
  }
  if (metric === 'estimatedVramBytes')
    return {
      target: kind,
      field: 'textures',
      hint: 'Reduce decoded atlas area or geometry buffers, including all LODs.',
    };
  if (metric === 'glbBytes') {
    return {
      target: kind,
      field: 'textures',
      hint: `Reduce texture resolution/palette size to cut glbBytes from ${actual} to <= ${limit}.`,
    };
  }
  if (metric === 'lod1Ratio') {
    return {
      target: `${kind}_LOD1`,
      field: 'lod1',
      hint: `Decimate LOD1 geometry so triangle ratio drops from ${actual} to <= ${limit}.`,
    };
  }
  if (metric === 'lod2DrawCalls') {
    return {
      target: `${kind}_LOD2`,
      field: 'lod2',
      hint: `Merge LOD2 primitives into 1 draw call (currently ${actual}, expected ${limit}).`,
    };
  }
  return {
    target: kind,
    field: 'quantization',
    hint: `Export all vertex streams via KHR_mesh_quantization (${actual} unquantized primitive(s)).`,
  };
};

const checkLodViolations = (
  m: GlbPerformanceMetrics,
  b: GlbPerformanceBudget,
  geometry: ReadonlyMap<string, number>,
  mandatory: LodMandatory | undefined,
): GlbPerformanceViolation[] => {
  const { kind } = b;
  const out: GlbPerformanceViolation[] = [];
  const allowed = lod1Allowance(m.triangles, b, mandatory);
  const ratio = m.triangles > 0 ? m.lod1Triangles / m.triangles : m.lod1Triangles > 0 ? 1 : 0;
  const structure = ['structure', 'tree'].includes(kind);
  if (kind === 'vehicle') {
    for (const metric of ['lod1Triangles', 'lod2Triangles'] as const) {
      if (!m[metric])
        out.push({
          metric,
          actual: 0,
          limit: 1,
          message: `A vehicle requires nonempty geometry for ${metric}.`,
        });
    }
  }
  if (m.hasLod1 && m.lod1Triangles > allowed) {
    const retained = [...geometry].map(([role, n]) => `${role} ${n}`).join(', ');
    const detail = structure
      ? ` Automatic LOD1 retains ${m.lod1Triangles} triangles (${retained}) for a target of ${allowed}.`
      : '';
    const basis = describeLodMandatory(mandatory);
    const actual = Math.round(ratio * 1000) / 1000;
    const limit = Math.round((allowed / Math.max(1, m.triangles)) * 1000) / 1000;
    out.push({
      metric: 'lod1Ratio',
      actual,
      limit,
      message: `LOD1 ratio ${ratio.toFixed(3)} exceeds ${b.maxLod1Ratio} for ${kind}: ${m.lod1Triangles} triangles, ${allowed} allowed.${basis}${detail}`,
      suggestedFix: structure
        ? {
            target: `${kind}_LOD1`,
            field: 'geometry',
            hint: geometry.has('props')
              ? 'Use fewer exterior prop instances or simplify their source meshes.'
              : geometry.has('foliage')
                ? 'Group scattered leaf blocks into contiguous crowns.'
                : 'Join isolated exterior runs, simplify stepped trim or use fewer alternating block materials while keeping openings clear.',
          }
        : buildPerfSuggestedFix('lod1Ratio', actual, limit, kind),
    });
  }
  if (m.hasLod2 && m.lod2DrawCalls !== b.requiredLod2DrawCalls) {
    out.push({
      metric: 'lod2DrawCalls',
      actual: m.lod2DrawCalls,
      limit: b.requiredLod2DrawCalls,
      message: `LOD2 drawCalls ${m.lod2DrawCalls} must equal ${b.requiredLod2DrawCalls}.`,
      suggestedFix: buildPerfSuggestedFix(
        'lod2DrawCalls',
        m.lod2DrawCalls,
        b.requiredLod2DrawCalls,
        kind,
      ),
    });
  }
  return out;
};

/** A crown record counts only where it states the shell the tree's two tiers really draw. */
const crownClaimHolds = (
  claim: LodMandatory & { readonly crown: true },
  kind: GlbPerformanceKind,
  near: number,
  leaves: readonly number[],
): boolean =>
  kind === 'tree' &&
  Number.isInteger(claim.triangles) &&
  claim.triangles > 0 &&
  claim.triangles === leaves[1] &&
  claim.triangles <= leaves[0]! &&
  claim.reducible === near - claim.triangles;

/** Evaluate a GLB byte buffer against Ashfox tiered runtime performance budgets. */
export const evaluateGlbPerformance = (
  bytes: Uint8Array,
  budget: GlbPerformanceBudget,
  options?: GlbPerformanceOptions,
): GlbPerformanceReport => {
  const read = readPerformance(bytes, options);
  const { metrics: m, unresolvedImages, geometry, leaves } = read;
  const { kind, maxTriangles, maxGlbBytes, maxLod1Ratio, requiredLod2DrawCalls } = budget;
  const maxDrawCalls =
    m.skinned && 'maxSkinnedDrawCalls' in budget ? budget.maxSkinnedDrawCalls : budget.maxDrawCalls;
  const b = {
    kind,
    maxDrawCalls,
    maxTriangles,
    maxGlbBytes,
    maxLod1Ratio,
    requiredLod2DrawCalls,
    ...(kind === 'vehicle' && {
      maxEstimatedVramBytes: budget.maxEstimatedVramBytes,
    }),
    ...('enforceLods' in budget && {
      maxLod2Triangles: budget.maxLod2Triangles,
    }),
    ...('minJoints' in budget && {
      minExtent: budget.minExtent,
      minJoints: budget.minJoints,
    }),
  };
  const checks: Array<readonly [GlbPerformanceViolation['metric'], number, number]> = [
    ['drawCalls', m.drawCalls, b.maxDrawCalls],
    ['triangles', m.triangles, b.maxTriangles],
    ['glbBytes', m.glbBytes, b.maxGlbBytes],
    ['unquantizedPrimitives', m.unquantizedPrimitives, 0],
  ];
  if (kind === 'vehicle')
    checks.push(['estimatedVramBytes', m.estimatedVramBytes, budget.maxEstimatedVramBytes]);
  const violations: GlbPerformanceViolation[] = checks
    .filter(([, actual, limit]) => actual > limit)
    .map(([metric, actual, limit]) => ({
      metric,
      actual,
      limit,
      message: `${metric} ${actual} exceeds ${limit} for ${kind}.`,
      suggestedFix: buildPerfSuggestedFix(metric, actual, limit, kind),
    }));
  if (kind === 'vehicle' && unresolvedImages)
    violations.push({
      metric: 'unresolvedImages',
      actual: unresolvedImages,
      limit: 0,
      message: `Cannot estimate vehicle residency for ${unresolvedImages} unresolved images.`,
    });
  if ('enforceLods' in budget) {
    if ('minJoints' in budget && !m.skinned)
      violations.push({
        metric: 'skinned',
        actual: 0,
        limit: 1,
        message: `${kind} requires a skinned mesh.`,
      });
    if (m.lod2Triangles > budget.maxLod2Triangles)
      violations.push({
        metric: 'lod2Triangles',
        actual: m.lod2Triangles,
        limit: budget.maxLod2Triangles,
        message: `LOD2 triangles ${m.lod2Triangles} exceed ${budget.maxLod2Triangles} for ${kind}.`,
      });
  }
  let mandatory = read.mandatory;
  if (mandatory?.crown && !crownClaimHolds(mandatory, kind, m.triangles, leaves)) {
    violations.push({
      metric: 'lod1Ratio',
      actual: mandatory.triangles,
      limit: leaves[1]!,
      message: `The crown record (${mandatory.triangles} mandatory, ${mandatory.reducible} reducible) does not match the drawn geometry.`,
    });
    mandatory = undefined;
  }
  violations.push(...checkLodViolations(m, budget, geometry, mandatory));
  return {
    kind,
    passed: violations.length === 0,
    metrics: m,
    budget: {
      ...b,
      ...(m.hasLod1 && {
        maxLod1Triangles: lod1Allowance(m.triangles, budget, mandatory),
      }),
      ...(mandatory && { lod1Mandatory: mandatory }),
    },
    violations,
  };
};
