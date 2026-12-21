/**
 * Shared leaf contracts, payload/digest validation, canonical GLB primitive
 * framing and byte-credit bounded streaming sink for PCG regional artifacts.
 */

import {
  PCG_ARTIFACT_LAYOUTS,
  assertPcgDigest,
  assertPcgSafePath,
  pcgSha256Hex,
  type PcgArtifactKind,
  type PcgArtifactRef,
  type PcgBounds3,
  type PcgCodec,
} from '../../../../../../../library/sdk/spec/pcgTile';
import { encodeGlbContainer } from '../../mesh/glb';
import { PCG_CHUNK_PAYLOAD_LIMIT_BYTES } from './pyramid';

/** Default chunks per page axis (16 x 16 = 256 chunks, 1024 m x 1024 m per page). */
export const PCG_DEFAULT_CELLS_PER_PAGE = 16;

/** Default bounded byte credit cap for in-flight sink writes. */
export const PCG_DEFAULT_MAX_IN_FLIGHT_BYTES = 8 * 1024 * 1024;

export interface PcgSinkStats {
  readonly bytesWritten: number;
  readonly artifactsWritten: number;
  readonly peakInFlightBytes: number;
  readonly maxInFlightBytes: number;
  readonly peakBackpressureWaits: number;
  readonly aborted: boolean;
  readonly rootCommitted: boolean;
}

export interface PcgArtifactSink {
  readonly write: (
    path: string,
    bytes: Uint8Array,
    digest: string,
    signal?: AbortSignal,
  ) => Promise<void> | void;
  readonly commitRoot: (
    path: string,
    bytes: Uint8Array,
    digest: string,
    signal?: AbortSignal,
  ) => Promise<void> | void;
  readonly abort?: (reason: unknown) => Promise<void> | void;
}

interface PcgCreditBoundedSink extends PcgArtifactSink {
  readonly stats: () => PcgSinkStats;
}

export interface PcgGlbMeshInput {
  readonly positions: Float32Array;
  readonly normals?: Float32Array;
  readonly uvs?: Float32Array;
  readonly colors?: Float32Array;
  readonly indices?: Uint16Array | Uint32Array;
}

const align4 = (n: number): number => (n + 3) & ~3;

const assertFiniteArray = (arr: Float32Array, label: string): void => {
  for (let i = 0; i < arr.length; i += 1) {
    if (!Number.isFinite(arr[i]!)) {
      throw new Error(`PCG artifact ${label} contains non-finite value at index ${i}`);
    }
  }
};

const computePosMinMax = (
  positions: Float32Array,
): { readonly min: [number, number, number]; readonly max: [number, number, number] } => {
  let [minX, minY, minZ] = [Infinity, Infinity, Infinity];
  let [maxX, maxY, maxZ] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i]!, positions[i + 1]!, positions[i + 2]!];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
};

/** Validates that a binary payload is non-empty and within the 2 MiB chunk ceiling. */
const assertPayloadLimit = (bytes: Uint8Array, label: string): void => {
  if (bytes.byteLength === 0) throw new Error(`PCG artifact '${label}' is empty`);
  if (bytes.byteLength > PCG_CHUNK_PAYLOAD_LIMIT_BYTES) {
    throw new Error(
      `PCG artifact '${label}' (${bytes.byteLength} B) exceeds limit ${PCG_CHUNK_PAYLOAD_LIMIT_BYTES} B`,
    );
  }
};

/** Builds a digest-addressed immutable relative path passing `assertPcgSafePath`. */
export const digestAddressedPath = (prefix: string, digest: string, ext: string): string => {
  const safeDigest = assertPcgDigest(digest, 'artifact.digest');
  return assertPcgSafePath(`${prefix}/${safeDigest.slice(0, 16)}.${ext}`, 'artifact.path');
};

/** Constructs a verified `PcgArtifactRef` using canonical layouts and SHA-256 digest. */
export const makeArtifactRef = (
  kind: PcgArtifactKind,
  path: string,
  codec: PcgCodec,
  bytes: Uint8Array,
  bounds: PcgBounds3,
): { readonly ref: PcgArtifactRef; readonly digest: string } => {
  assertPcgSafePath(path, `artifact.${kind}.path`);
  assertPayloadLimit(bytes, path);
  const digest = pcgSha256Hex(bytes);
  return {
    digest,
    ref: {
      kind,
      path,
      layout: PCG_ARTIFACT_LAYOUTS[kind],
      codec,
      byteLength: bytes.byteLength,
      digest,
      boundsMin: bounds.min,
      boundsMax: bounds.max,
    },
  };
};

interface GlbBufferPlan {
  readonly bufferViews: {
    readonly buffer: number;
    readonly byteOffset: number;
    readonly byteLength: number;
    readonly target?: number;
  }[];
  readonly accessors: {
    readonly bufferView: number;
    readonly componentType: number;
    readonly count: number;
    readonly type: 'SCALAR' | 'VEC2' | 'VEC3';
    readonly min?: readonly number[];
    readonly max?: readonly number[];
  }[];
  readonly ranges: { readonly offset: number; readonly bytes: Uint8Array }[];
  offset: number;
}

const pushGlbAttribute = (
  plan: GlbBufferPlan,
  data: ArrayBufferView,
  componentType: number,
  count: number,
  type: 'SCALAR' | 'VEC2' | 'VEC3',
  target: number,
  bounds?: { readonly min: readonly number[]; readonly max: readonly number[] },
): number => {
  const raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const byteOffset = plan.offset;
  plan.ranges.push({ offset: byteOffset, bytes: raw });
  plan.offset = align4(byteOffset + raw.byteLength);
  const bufferView = plan.bufferViews.length;
  plan.bufferViews.push({ buffer: 0, byteOffset, byteLength: raw.byteLength, target });
  const accessorIdx = plan.accessors.length;
  plan.accessors.push({
    bufferView,
    componentType,
    count,
    type,
    ...(bounds ? { min: bounds.min, max: bounds.max } : {}),
  });
  return accessorIdx;
};

/** Encodes a single indexed/non-indexed triangle primitive into a canonical glTF 2.0 GLB. */
export const encodeSingleMeshGlb = (
  name: string,
  mesh: PcgGlbMeshInput,
  nodeExtras: Readonly<Record<string, unknown>>,
  translation?: readonly [number, number, number],
  assetExtras?: Readonly<Record<string, unknown>>,
): Uint8Array => {
  const { positions, normals, uvs, colors, indices } = mesh;
  if (positions.length === 0 || positions.length % 3 !== 0) {
    throw new Error(`PCG GLB '${name}': positions must be a non-empty multiple of 3`);
  }
  assertFiniteArray(positions, `${name}.positions`);
  const vertCount = positions.length / 3;
  const plan: GlbBufferPlan = { bufferViews: [], accessors: [], ranges: [], offset: 0 };
  const attributes: Record<string, number> = {
    POSITION: pushGlbAttribute(
      plan,
      positions,
      5126,
      vertCount,
      'VEC3',
      34962,
      computePosMinMax(positions),
    ),
  };
  if (normals && normals.length === positions.length) {
    assertFiniteArray(normals, `${name}.normals`);
    attributes.NORMAL = pushGlbAttribute(plan, normals, 5126, vertCount, 'VEC3', 34962);
  }
  if (uvs && uvs.length === vertCount * 2) {
    assertFiniteArray(uvs, `${name}.uvs`);
    attributes.TEXCOORD_0 = pushGlbAttribute(plan, uvs, 5126, vertCount, 'VEC2', 34962);
  }
  if (colors && colors.length === vertCount * 3) {
    assertFiniteArray(colors, `${name}.colors`);
    attributes.COLOR_0 = pushGlbAttribute(plan, colors, 5126, vertCount, 'VEC3', 34962);
  }
  const indexAccessor = indices
    ? pushGlbAttribute(
        plan,
        indices,
        indices instanceof Uint32Array ? 5125 : 5123,
        indices.length,
        'SCALAR',
        34963,
      )
    : undefined;
  const gltf = {
    asset: {
      version: '2.0',
      generator: 'ashfox-pcg',
      ...(assetExtras ? { extras: assetExtras } : {}),
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        name,
        mesh: 0,
        ...(translation ? { translation: [...translation] } : {}),
        extras: nodeExtras,
      },
    ],
    meshes: [
      {
        name,
        primitives: [
          {
            attributes,
            ...(indexAccessor !== undefined ? { indices: indexAccessor } : {}),
            mode: 4,
          },
        ],
      },
    ],
    buffers: [{ byteLength: plan.offset }],
    bufferViews: plan.bufferViews,
    accessors: plan.accessors,
  };
  const glb = encodeGlbContainer(gltf, { byteLength: plan.offset, ranges: plan.ranges });
  assertPayloadLimit(glb, name);
  return glb;
};

const toAbortError = (reason: unknown): Error =>
  reason instanceof Error
    ? reason
    : new Error(`PCG publish aborted: ${String(reason ?? 'cancelled')}`);

interface CreditWaiter {
  readonly need: number;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

const verifySinkPayload = (path: string, bytes: Uint8Array, digest: string): void => {
  assertPcgSafePath(path, 'sink.path');
  assertPayloadLimit(bytes, path);
  assertPcgDigest(digest, 'sink.digest');
  const actual = pcgSha256Hex(bytes);
  if (actual !== digest) {
    throw new Error(`PCG artifact digest mismatch at '${path}': expected ${digest}, got ${actual}`);
  }
};

interface CreditQueue {
  readonly waiters: CreditWaiter[];
  readonly drainWaiters: { readonly resolve: () => void; readonly reject: (err: Error) => void }[];
  readonly maxInFlightBytes: number;
  inFlightBytes: number;
  peakInFlightBytes: number;
  bytesWritten: number;
  artifactsWritten: number;
  peakBackpressureWaits: number;
  rootCommitted: boolean;
  failure: Error | null;
  aborted: boolean;
}

const createCreditQueue = (maxInFlightBytes: number): CreditQueue => ({
  waiters: [],
  drainWaiters: [],
  maxInFlightBytes,
  inFlightBytes: 0,
  peakInFlightBytes: 0,
  bytesWritten: 0,
  artifactsWritten: 0,
  peakBackpressureWaits: 0,
  rootCommitted: false,
  failure: null,
  aborted: false,
});

const reserveCredit = (q: CreditQueue, amount: number): void => {
  q.inFlightBytes += amount;
  if (q.inFlightBytes > q.peakInFlightBytes) q.peakInFlightBytes = q.inFlightBytes;
};

const wakeCreditWaiters = (q: CreditQueue): void => {
  while (q.waiters.length > 0 && !q.failure) {
    const head = q.waiters[0]!;
    if (q.inFlightBytes + head.need > q.maxInFlightBytes) break;
    q.waiters.shift();
    reserveCredit(q, head.need);
    head.resolve();
  }
  if (q.inFlightBytes === 0 && !q.failure) {
    while (q.drainWaiters.length > 0) q.drainWaiters.shift()!.resolve();
  }
};

const releaseCredit = (q: CreditQueue, amount: number): void => {
  q.inFlightBytes = Math.max(0, q.inFlightBytes - amount);
  wakeCreditWaiters(q);
};

const failCreditQueue = (q: CreditQueue, inner: PcgArtifactSink, err: Error): void => {
  if (!q.failure) q.failure = err;
  q.aborted = true;
  while (q.waiters.length > 0) q.waiters.shift()!.reject(q.failure);
  while (q.drainWaiters.length > 0) q.drainWaiters.shift()!.reject(q.failure);
  void inner.abort?.(q.failure);
};

const acquireCredit = (q: CreditQueue, inner: PcgArtifactSink, need: number): Promise<void> => {
  if (q.failure) return Promise.reject(q.failure);
  if (need > q.maxInFlightBytes) {
    const err = new Error(
      `PCG artifact (${need} B) exceeds sink credit cap (${q.maxInFlightBytes} B)`,
    );
    failCreditQueue(q, inner, err);
    return Promise.reject(err);
  }
  if (q.inFlightBytes + need <= q.maxInFlightBytes && q.waiters.length === 0) {
    reserveCredit(q, need);
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    q.waiters.push({ need, resolve, reject });
    if (q.waiters.length > q.peakBackpressureWaits) q.peakBackpressureWaits = q.waiters.length;
  });
};

const waitCreditDrain = (q: CreditQueue): Promise<void> => {
  if (q.failure) return Promise.reject(q.failure);
  if (q.inFlightBytes === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    q.drainWaiters.push({ resolve, reject });
  });
};

const runCheckedWrite = async (
  q: CreditQueue,
  inner: PcgArtifactSink,
  path: string,
  bytes: Uint8Array,
  digest: string,
  signal?: AbortSignal,
): Promise<void> => {
  if (signal?.aborted) {
    const err = toAbortError(signal.reason);
    failCreditQueue(q, inner, err);
    throw err;
  }
  if (q.failure) throw q.failure;
  try {
    verifySinkPayload(path, bytes, digest);
  } catch (err) {
    const error = toAbortError(err);
    failCreditQueue(q, inner, error);
    throw error;
  }
  await acquireCredit(q, inner, bytes.byteLength);
  try {
    if (q.failure) throw q.failure;
    await inner.write(path, bytes, digest, signal);
    q.bytesWritten += bytes.byteLength;
    q.artifactsWritten += 1;
  } catch (err) {
    failCreditQueue(q, inner, toAbortError(err));
    throw q.failure;
  } finally {
    releaseCredit(q, bytes.byteLength);
  }
};

/**
 * Wraps an `PcgArtifactSink` with strict byte credits, FIFO backpressure,
 * SHA-256 integrity checks, payload limits, and fail-closed abort semantics.
 */
export const createCreditBoundedSink = (
  inner: PcgArtifactSink,
  maxInFlightBytes = PCG_DEFAULT_MAX_IN_FLIGHT_BYTES,
  signal?: AbortSignal,
): PcgCreditBoundedSink => {
  if (!Number.isSafeInteger(maxInFlightBytes) || maxInFlightBytes <= 0) {
    throw new Error(
      `PCG sink maxInFlightBytes must be a positive integer, got ${maxInFlightBytes}`,
    );
  }
  const q = createCreditQueue(maxInFlightBytes);
  const onAbort = (): void => failCreditQueue(q, inner, toAbortError(signal?.reason));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  return {
    write: (path, bytes, digest, callSignal) =>
      runCheckedWrite(q, inner, path, bytes, digest, callSignal ?? signal),
    async commitRoot(path, bytes, digest, callSignal) {
      await waitCreditDrain(q);
      const activeSignal = callSignal ?? signal;
      if (q.failure || activeSignal?.aborted) {
        const err = q.failure ?? toAbortError(activeSignal?.reason);
        failCreditQueue(q, inner, err);
        throw err;
      }
      verifySinkPayload(path, bytes, digest);
      try {
        await inner.commitRoot(path, bytes, digest, activeSignal);
        q.bytesWritten += bytes.byteLength;
        q.artifactsWritten += 1;
        q.rootCommitted = true;
      } catch (err) {
        failCreditQueue(q, inner, toAbortError(err));
        throw q.failure;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
    abort(reason) {
      signal?.removeEventListener('abort', onAbort);
      failCreditQueue(q, inner, toAbortError(reason));
      return Promise.resolve();
    },
    stats: () => ({
      bytesWritten: q.bytesWritten,
      artifactsWritten: q.artifactsWritten,
      peakInFlightBytes: q.peakInFlightBytes,
      maxInFlightBytes: q.maxInFlightBytes,
      peakBackpressureWaits: q.peakBackpressureWaits,
      aborted: q.aborted,
      rootCommitted: q.rootCommitted,
    }),
  };
};
