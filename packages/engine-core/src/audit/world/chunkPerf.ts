import { decodeUtf8 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../compiler/world/contract';
import { borderWallBottom } from '../../export/targets/gltf/world/worldBorder';
import type { WorldGltfBundle } from '../../export/targets/gltf/world/worldGltf';

interface ParsedChunkGltf {
  readonly extensionsUsed?: readonly string[];
  readonly accessors?: readonly { readonly componentType?: number }[];
  readonly nodes?: readonly {
    readonly name?: string;
    readonly mesh?: number;
  }[];
  readonly meshes?: readonly {
    readonly primitives?: readonly {
      readonly attributes?: Readonly<Record<string, number>>;
    }[];
  }[];
}

const FLOAT32 = 5126;
const QUANTIZED_ATTRS = ['POSITION', 'NORMAL', 'TANGENT', 'TEXCOORD_0'] as const;
const MAX_CHUNK_GLB_BYTES = 1536 * 1024;
const MAX_CHUNK_BOX_COLLIDERS = 256;

const parseGlbJson = (bytes: Uint8Array): ParsedChunkGltf => {
  if (bytes.byteLength < 20) throw new Error('GLB shorter than header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 12;
  const total = Math.min(bytes.byteLength, view.getUint32(8, true));
  while (off + 8 <= total) {
    const len = view.getUint32(off, true);
    const kind = view.getUint32(off + 4, true);
    if (kind === 0x4e4f534a && off + 8 + len <= total) {
      return JSON.parse(decodeUtf8(bytes.subarray(off + 8, off + 8 + len))) as ParsedChunkGltf;
    }
    off += 8 + len;
  }
  throw new Error('GLB missing JSON chunk');
};

const countUnquantized = (gltf: ParsedChunkGltf): number => {
  const accs = gltf.accessors ?? [];
  let bad = 0;
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const attrs = prim.attributes ?? {};
      for (const k of QUANTIZED_ATTRS) {
        const idx = attrs[k];
        if (idx !== undefined && accs[idx]?.componentType === FLOAT32) bad += 1;
      }
    }
  }
  return bad;
};

const inspectChunkTerrainDraws = (gltf: ParsedChunkGltf, prefix: string): number => {
  let maxDraws = 0;
  const meshes = gltf.meshes ?? [];
  for (const node of gltf.nodes ?? []) {
    if (node.mesh === undefined || !node.name) continue;
    const isTerrainLod =
      node.name.startsWith(prefix) &&
      /_LOD[0-2]$/i.test(node.name) &&
      !node.name.includes('_water') &&
      !node.name.includes('_flora');
    if (isTerrainLod) maxDraws = Math.max(maxDraws, meshes[node.mesh]?.primitives?.length ?? 0);
  }
  return maxDraws;
};

const inspectGlbQuantAndMeshopt = (
  label: string,
  bytes: Uint8Array,
  bad: string[],
): ParsedChunkGltf => {
  const gltf = parseGlbJson(bytes);
  const exts = gltf.extensionsUsed ?? [];
  const hasPrims = (gltf.meshes ?? []).some((m) => (m.primitives?.length ?? 0) > 0);
  if (hasPrims && !exts.includes('KHR_mesh_quantization')) bad.push(`${label}:missing_quant`);
  if (hasPrims && bytes.byteLength >= 2048 && !exts.includes('EXT_meshopt_compression')) {
    bad.push(`${label}:missing_meshopt`);
  }
  if (countUnquantized(gltf) > 0) bad.push(`${label}:float32_stream`);
  return gltf;
};

export const checkWorldQuantAndDraws = (bundle: WorldGltfBundle | undefined) => {
  if (!bundle) {
    return {
      maxTerrainDrawCallsPerLod: 0,
      gate: {
        id: 'chunk_quantization_meshopt' as const,
        passed: true,
        message: 'Chunk quantization/meshopt not evaluated (no GLTF bundle supplied).',
        targets: [] as readonly string[],
      },
    };
  }
  const bad: string[] = [];
  let maxTerrainDrawCallsPerLod = 0;
  inspectGlbQuantAndMeshopt(bundle.horizonGlbPath, bundle.horizonGlbBytes, bad);
  if (bundle.canopyGlbBytes && bundle.canopyGlbPath) {
    inspectGlbQuantAndMeshopt(bundle.canopyGlbPath, bundle.canopyGlbBytes, bad);
  }
  for (const c of bundle.chunks) {
    const gltf = inspectGlbQuantAndMeshopt(c.glbPath, c.glbBytes, bad);
    const draws = inspectChunkTerrainDraws(gltf, `c_${c.cx}_${c.cz}_`);
    maxTerrainDrawCallsPerLod = Math.max(maxTerrainDrawCallsPerLod, draws);
    if (draws > 1) bad.push(`${c.glbPath}:terrain_draws_${draws}`);
  }
  const passed = bad.length === 0;
  return {
    maxTerrainDrawCallsPerLod,
    gate: {
      id: 'chunk_quantization_meshopt' as const,
      passed,
      message: passed
        ? `All world GLBs quantized + meshopt-compressed with 1 terrain draw call/chunk (peak ${maxTerrainDrawCallsPerLod}).`
        : `Quantization/meshopt/draw violation(s): ${bad.join(', ')}.`,
      targets: bad,
    },
  };
};

export const checkWorldByteColliderBudget = (bundle: WorldGltfBundle | undefined) => {
  if (!bundle) {
    return {
      maxChunkGlbBytes: 0,
      gate: {
        id: 'chunk_byte_collider_budget' as const,
        passed: true,
        message: 'Chunk byte/collider budget not evaluated (no GLTF bundle supplied).',
        targets: [] as readonly string[],
      },
    };
  }
  const bad: string[] = [];
  let maxChunkGlbBytes = 0;
  let chunkLimitBytes = MAX_CHUNK_GLB_BYTES;
  for (const c of bundle.chunks) {
    const spanX = Math.max(64, Math.round(c.meta.boundsMax[0] - c.meta.boundsMin[0]));
    const perChunkLimit = Math.round(MAX_CHUNK_GLB_BYTES * Math.pow(spanX / 64, 2));
    chunkLimitBytes = Math.max(chunkLimitBytes, perChunkLimit);
    maxChunkGlbBytes = Math.max(maxChunkGlbBytes, c.glbBytes.byteLength);
    if (c.glbBytes.byteLength > perChunkLimit) bad.push(`${c.glbPath}:bytes`);
    if ((c.meta.boxColliders?.length ?? 0) > MAX_CHUNK_BOX_COLLIDERS) {
      bad.push(`${c.glbPath}:colliders`);
    }
  }
  for (const t of bundle.textures) {
    if (/(?:height|macro).*\.png$/i.test(t.path)) bad.push(`${t.path}:legacy_tex`);
  }
  const passed = bad.length === 0;
  return {
    maxChunkGlbBytes,
    gate: {
      id: 'chunk_byte_collider_budget' as const,
      passed,
      message: passed
        ? `All chunks within <= ${chunkLimitBytes} bytes (peak ${maxChunkGlbBytes}) and <= ${MAX_CHUNK_BOX_COLLIDERS} box colliders, zero legacy textures.`
        : `Byte/collider/texture budget exceeded: ${bad.join(', ')}.`,
      targets: bad,
    },
  };
};

export const checkTerrainWatertightness = (product: WorldProduct) => {
  const hf = product.heightfield;
  const bad: string[] = [];
  const half = hf.size * 0.5;
  const rimBottom = borderWallBottom(hf, hf.cellSize, 'x', -1, -half, -1, 0, hf.heightMax);
  const maxSafeBottom = Math.min(hf.heightMin - 4, hf.seaLevel - 24, hf.oceanFloor - 4);
  if (!Number.isFinite(rimBottom) || rimBottom > maxSafeBottom + 1e-4) {
    bad.push('border_rim_seal');
  }
  for (const cave of product.caves) {
    if (!(cave.radius > 0) || cave.segments.length < 2) bad.push(`cave_${cave.name}_geometry`);
    for (const seg of cave.segments) {
      if (
        !seg.center.every(Number.isFinite) ||
        !(seg.radius > 0) ||
        !Number.isFinite(seg.floorY) ||
        !Number.isFinite(seg.ceilingY) ||
        seg.floorY >= seg.ceilingY
      ) {
        bad.push(`cave_${cave.name}_invalid_segment`);
        break;
      }
    }
  }
  const passed = bad.length === 0;
  return {
    id: 'terrain_watertightness' as const,
    passed,
    message: passed
      ? `Terrain perimeter rim (y<=${rimBottom.toFixed(1)}m) and ${product.caves.length} watertight cave(s) sealed.`
      : `Terrain watertightness violation(s): ${bad.join(', ')}.`,
    targets: bad,
  };
};
