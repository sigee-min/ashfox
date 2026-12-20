import { type WorldProduct } from '../../compiler/world/contract';
import {
  collectTerrainSeamGaps,
  formatSeamGapRect,
} from '../../export/targets/gltf/world/worldSeal';
import { parseGlbContainer } from '../../export/targets/gltf/mesh/glb';
import type {
  WorldChunkArtifact,
  WorldGltfBundle,
} from '../../export/targets/gltf/world/worldGltf';
/**
 * GLB cap for nominal chunks up to 64 m. Raised from 1536 KiB for the #688 light bake, then a final time to 2048 KiB:
 * merging only along exact affine `_LIGHT_ST` corner fields adds vertices on lamp-lit facades.
 */
const MAX_CHUNK_GLB_BYTES = 2048 * 1024;

interface ParsedChunkGltf {
  readonly extensionsUsed?: readonly string[];
  readonly accessors?: readonly { readonly componentType?: number }[];
  readonly nodes?: readonly {
    readonly name?: string;
    readonly mesh?: number;
    readonly extras?: {
      readonly ashfoxRole?: string;
      readonly ashfoxTier?: number;
    };
  }[];
  readonly meshes?: readonly {
    readonly primitives?: readonly {
      readonly attributes?: Readonly<Record<string, number>>;
    }[];
  }[];
}

const FLOAT32 = 5126;
const QUANTIZED_ATTRS = ['POSITION', 'NORMAL', 'TANGENT', 'TEXCOORD_0'] as const;

const parseGlbJson = (bytes: Uint8Array): ParsedChunkGltf => {
  const parsed = parseGlbContainer<ParsedChunkGltf>(bytes);
  if (!parsed) throw new Error('Invalid GLB container');
  return parsed.gltf;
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

const inspectChunkTerrainDraws = (gltf: ParsedChunkGltf): number => {
  let maxDraws = 0;
  const meshes = gltf.meshes ?? [];
  for (const node of gltf.nodes ?? []) {
    if (node.mesh === undefined || node.extras?.ashfoxRole !== 'terrain') continue;
    maxDraws = Math.max(maxDraws, meshes[node.mesh]?.primitives?.length ?? 0);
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
    const draws = inspectChunkTerrainDraws(gltf);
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

/** GLB byte cap for a chunk of `chunkSize` meters (2048 KiB through 64 m, scaled by area above). */
const chunkGlbByteLimit = (chunkSize: number): number => {
  const scale = Math.max(1, chunkSize / 64);
  return Math.round(MAX_CHUNK_GLB_BYTES * scale ** 2);
};

export const checkWorldChunkByteBudget = (
  bundle:
    | {
        readonly chunkSize: number;
        readonly chunks: readonly Pick<WorldChunkArtifact, 'glbBytes' | 'glbPath'>[];
      }
    | undefined,
) => {
  if (!bundle) {
    return {
      maxChunkGlbBytes: 0,
      chunkLimitBytes: 0,
      gate: {
        id: 'chunk_byte_budget' as const,
        passed: true,
        message: 'Chunk GLB byte budget not evaluated (no GLTF bundle supplied).',
        targets: [] as readonly string[],
      },
    };
  }
  const bad: string[] = [];
  let maxChunkGlbBytes = 0;
  const chunkLimitBytes = chunkGlbByteLimit(bundle.chunkSize);
  for (const c of bundle.chunks) {
    maxChunkGlbBytes = Math.max(maxChunkGlbBytes, c.glbBytes.byteLength);
    if (c.glbBytes.byteLength > chunkLimitBytes) bad.push(`${c.glbPath}:bytes`);
  }
  const passed = bad.length === 0;
  return {
    maxChunkGlbBytes,
    chunkLimitBytes,
    gate: {
      id: 'chunk_byte_budget' as const,
      passed,
      message: passed
        ? `All chunks within <= ${chunkLimitBytes} bytes (peak ${maxChunkGlbBytes}) of GLB data.`
        : `Chunk GLB byte budget exceeded: ${bad.join(', ')}.`,
      targets: bad,
    },
  };
};

export const checkCaveMetadata = (product: WorldProduct) => {
  const bad: string[] = [];
  for (const cave of product.caves) {
    if (!Number.isFinite(cave.radius) || cave.radius <= 0 || cave.segments.length < 2) {
      bad.push(`cave_${cave.name}_geometry`);
    }
    for (const seg of cave.segments) {
      if (
        !seg.center.every(Number.isFinite) ||
        !Number.isFinite(seg.radius) ||
        seg.radius <= 0 ||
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
    id: 'cave_metadata' as const,
    passed,
    message: passed
      ? `Cave metadata is valid for ${product.caves.length} cave(s).`
      : `Invalid cave metadata: ${bad.join(', ')}.`,
    targets: bad,
  };
};

const chunkKey = (x: number, z: number): string => `${x}:${z}`;

type TerrainChunk = Pick<WorldChunkArtifact, 'cx' | 'cz' | 'glbPath' | 'terrainSeal'>;

const chunkId = (chunk: TerrainChunk): string => `c_${chunk.cx}_${chunk.cz}`;

const collectBoundaryGaps = (
  chunk: TerrainChunk,
  neighbor: TerrainChunk,
  side: 1 | 3,
  bad: string[],
  actual: Set<string>,
): void => {
  const boundary = `${chunkId(chunk)}:${chunkId(neighbor)}`;
  const { aligned, spans } = collectTerrainSeamGaps(chunk.terrainSeal, neighbor.terrainSeal, side);
  if (!aligned) bad.push(`${chunk.glbPath}:${neighbor.glbPath}:seam_unaligned`);
  for (const span of spans) {
    actual.add(`${boundary}:${span.lodA}:${span.lodB}:${formatSeamGapRect(span)}`);
  }
};

const checkChunkTerrain = (chunk: TerrainChunk, bad: string[]): void => {
  chunk.terrainSeal.forEach((seal, tier) => {
    const label = `${chunk.glbPath}:lod${tier}`;
    if (seal.openRim) bad.push(`${label}:rim`);
    if (seal.invalidMesh || seal.missingFaces !== 0) bad.push(`${label}:exposed_faces`);
  });
};

const checkChunkSeals = (
  chunk: TerrainChunk,
  chunks: ReadonlyMap<string, TerrainChunk>,
  bad: string[],
  actual: Set<string>,
): void => {
  checkChunkTerrain(chunk, bad);
  const east = chunks.get(chunkKey(chunk.cx + 1, chunk.cz));
  const south = chunks.get(chunkKey(chunk.cx, chunk.cz + 1));
  if (east) collectBoundaryGaps(chunk, east, 1, bad, actual);
  if (south) collectBoundaryGaps(chunk, south, 3, bad, actual);
};

export const checkTerrainWatertightness = (
  product: WorldProduct,
  bundle: { readonly chunks: readonly TerrainChunk[] },
) => {
  const id = 'terrain_watertightness' as const;
  const chunks = new Map(bundle.chunks.map((chunk) => [chunkKey(chunk.cx, chunk.cz), chunk]));
  const n = product.heightfield.chunksPerAxis;
  const bad: string[] = [];
  const actual = new Set<string>();
  if (bundle.chunks.length !== n * n || chunks.size !== n * n) bad.push('chunk_coverage');
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const chunk = chunks.get(chunkKey(x, z));
      if (chunk) checkChunkSeals(chunk, chunks, bad, actual);
      else bad.push(`c_${x}_${z}:missing_mesh`);
    }
  }
  for (const span of [...actual].sort()) bad.push(`seam_gap:${span}`);
  const passed = bad.length === 0;
  const okMsg =
    'Emitted terrain faces cover the perimeter rim, cave surfaces, and chunk seams across LODs.';
  return {
    id,
    passed,
    message: passed ? okMsg : `Terrain watertightness violation(s): ${bad.join(', ')}.`,
    targets: bad,
  };
};
