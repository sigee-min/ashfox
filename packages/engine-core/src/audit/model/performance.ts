import { parseGlbContainer } from '../../export/targets/gltf/mesh/glb';
import type { StructureAuditProfile } from '../../compiler/structure/contract';
import type { AssetQualityProfile } from '../../model/compiled';
import type { AuditSuggestedFix } from '../contract';

export type GlbPerformanceKind = 'creature' | 'prop' | 'structure' | 'tree';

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

interface GlbPerformanceBudget {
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
    | 'lod1Ratio'
    | 'lod2DrawCalls'
    | 'unquantizedPrimitives';
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
  readonly suggestedFix?: AuditSuggestedFix;
}

interface GlbPerformanceReport {
  readonly kind: GlbPerformanceKind;
  readonly passed: boolean;
  readonly metrics: GlbPerformanceMetrics;
  readonly budget: GlbPerformanceBudget;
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
  readonly images?: readonly { readonly bufferView?: number; readonly uri?: string }[];
  readonly textures?: readonly unknown[];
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

const parsePngDimensions = (bytes: Uint8Array): { width: number; height: number } | null => {
  if (bytes.byteLength < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== 0x89504e47 || view.getUint32(12, false) !== 0x49484452) {
    return null;
  }
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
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
    return binChunk.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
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

const computeEstimatedVramBytes = (
  gltf: ParsedGltf,
  binChunk: Uint8Array | undefined,
  options?: GlbPerformanceOptions,
): number => {
  const views = gltf.bufferViews ?? [];
  let imageVram = 0;
  for (const image of gltf.images ?? []) {
    const imgBytes = resolveImageBytes(image, views, binChunk, options);
    const dims = imgBytes ? parsePngDimensions(imgBytes) : null;
    if (dims && dims.width > 0 && dims.height > 0) imageVram += dims.width * dims.height * 4 * 1.33;
  }
  let vboBytes = 0;
  for (const bvIdx of collectGeometryViews(gltf)) vboBytes += views[bvIdx]?.byteLength ?? 0;
  return Math.round(imageVram + vboBytes);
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

const nodeNameLodTier = (name: string | undefined): 0 | 1 | 2 | undefined => {
  if (!name) return undefined;
  if (/_lod1$/i.test(name)) return 1;
  if (/_lod2$/i.test(name)) return 2;
  return /_lod0$/i.test(name) ? 0 : undefined;
};

const readExplicitNodeTier = (node: ParsedNode): 0 | 1 | 2 | undefined => {
  const rawTier = (node as { extras?: { ashfoxTier?: unknown } }).extras?.ashfoxTier;
  return rawTier === 0 || rawTier === 1 || rawTier === 2 ? rawTier : nodeNameLodTier(node.name);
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
    ctx.triangles[tier] += tris * instances;
  }
  for (const child of node.children ?? []) visitLodNode(ctx, child, tier);
};

const collectLodStats = (gltf: ParsedGltf): LodCtx => {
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
): GlbPerformanceMetrics => {
  const { gltf, binChunk } = readGlbOrThrow(bytes);
  const stats = collectLodStats(gltf);
  return {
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
    estimatedVramBytes: computeEstimatedVramBytes(gltf, binChunk, options),
    unquantizedPrimitives: countUnquantizedPrimitives(gltf),
    extensionsUsed: [...(gltf.extensionsUsed ?? [])],
  };
};

const BUDGET_SPECS: Readonly<Record<GlbPerformanceKind, Omit<GlbPerformanceBudget, 'kind'>>> = {
  creature: {
    maxDrawCalls: 4,
    maxTriangles: 1500,
    maxGlbBytes: 320 * 1024,
    maxLod1Ratio: 0.55,
    requiredLod2DrawCalls: 1,
  },
  prop: {
    maxDrawCalls: 4,
    maxTriangles: 2000,
    maxGlbBytes: 192 * 1024,
    maxLod1Ratio: 0.65,
    requiredLod2DrawCalls: 1,
  },
  structure: {
    maxDrawCalls: 18,
    maxTriangles: 55000,
    maxGlbBytes: 6 * 1024 * 1024,
    maxLod1Ratio: 0.25,
    requiredLod2DrawCalls: 1,
  },
  // `role = tree` structures: cutout crowns cannot greedy-merge like walls, so LOD1 is foliage-aware.
  tree: {
    maxDrawCalls: 18,
    maxTriangles: 55000,
    maxGlbBytes: 6 * 1024 * 1024,
    maxLod1Ratio: 0.6,
    requiredLod2DrawCalls: 1,
  },
};

export const modelPerformanceKind = (
  profile: AssetQualityProfile | undefined,
): GlbPerformanceKind => (profile === 'creature' ? 'creature' : 'prop');

/** Canonical structure audit profile → GLB budget kind, shared by delivery and `inspect`/`check`. */
export const structurePerformanceKind = (
  auditProfile: StructureAuditProfile | undefined,
): GlbPerformanceKind => (auditProfile === 'tree' ? 'tree' : 'structure');

const budgetForKind = (kind: GlbPerformanceKind, skinned: boolean): GlbPerformanceBudget => {
  const spec = BUDGET_SPECS[kind];
  const skinnedDrawLimit = kind === 'creature' ? 3 : kind === 'prop' ? 2 : spec.maxDrawCalls;
  const maxDrawCalls = skinned ? skinnedDrawLimit : spec.maxDrawCalls;
  return { kind, ...spec, maxDrawCalls };
};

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

/** Models already at or below the 60-triangle LOD2 proxy floor cannot be part-pruned further. */
const MIN_LOD1_DECIMATION_TRIS = 60;

const checkLodViolations = (
  m: GlbPerformanceMetrics,
  b: GlbPerformanceBudget,
  kind: GlbPerformanceKind,
): GlbPerformanceViolation[] => {
  const out: GlbPerformanceViolation[] = [];
  if (m.hasLod1 && m.triangles > MIN_LOD1_DECIMATION_TRIS) {
    const ratio = m.triangles > 0 ? m.lod1Triangles / m.triangles : m.lod1Triangles > 0 ? 1 : 0;
    if (ratio > b.maxLod1Ratio) {
      const actual = Math.round(ratio * 1000) / 1000;
      out.push({
        metric: 'lod1Ratio',
        actual,
        limit: b.maxLod1Ratio,
        message: `LOD1 ratio ${ratio.toFixed(3)} exceeds ${b.maxLod1Ratio} for ${kind}.`,
        suggestedFix: buildPerfSuggestedFix('lod1Ratio', actual, b.maxLod1Ratio, kind),
      });
    }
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

/** Evaluate a GLB byte buffer against Ashfox tiered runtime performance budgets. */
export const evaluateGlbPerformance = (
  bytes: Uint8Array,
  kind: GlbPerformanceKind,
  options?: GlbPerformanceOptions,
): GlbPerformanceReport => {
  const m = inspectGlbPerformance(bytes, options);
  const b = budgetForKind(kind, m.skinned);
  const checks: ReadonlyArray<readonly [GlbPerformanceViolation['metric'], number, number]> = [
    ['drawCalls', m.drawCalls, b.maxDrawCalls],
    ['triangles', m.triangles, b.maxTriangles],
    ['glbBytes', m.glbBytes, b.maxGlbBytes],
    ['unquantizedPrimitives', m.unquantizedPrimitives, 0],
  ];
  const violations: GlbPerformanceViolation[] = checks
    .filter(([, actual, limit]) => actual > limit)
    .map(([metric, actual, limit]) => ({
      metric,
      actual,
      limit,
      message: `${metric} ${actual} exceeds ${limit} for ${kind}.`,
      suggestedFix: buildPerfSuggestedFix(metric, actual, limit, kind),
    }));
  violations.push(...checkLodViolations(m, b, kind));
  return { kind, passed: violations.length === 0, metrics: m, budget: b, violations };
};
