/**
 * Canonical engine-agnostic `delivery.json` (`ashfox-world-delivery`) wire and
 * validation contract (Layer 1 spec SSOT).
 *
 * Shared by `packages/asset-build` and every engine SDK (Three.js, Bevy 0.20.1).
 * All paths are world-relative (never origin- or site-prefixed) so bundles
 * relocate cleanly across hosts and directories. Validates closed records,
 * path safety, sorting, uniqueness, contiguous non-overlapping part ranges,
 * byte/count admission bounds, and generation bindings before exposure.
 */

import {
  isWireWhole,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';

export const WORLD_DELIVERY_FILE = 'delivery.json';
export const WORLD_DELIVERY_FORMAT = 'ashfox-world-delivery';
export const WORLD_DELIVERY_VERSION = 1;
export const WORLD_DELIVERY_GENERATION_DOMAIN = 'ashfox-world-delivery:1\n';

export const WORLD_PART_MAX_BYTES = 16 * 1024 * 1024;
export const WORLD_HOSTED_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const WORLD_OOO_MAX_BYTES = 2 * WORLD_PART_MAX_BYTES;
export const WORLD_DELIVERY_MAX_FILES = 8192;
export const WORLD_DELIVERY_MAX_PARTS = 1024;
export const WORLD_DELIVERY_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const WORLD_DELIVERY_CONCURRENCY = 4;

export const WORLD_DELIVERY_LAYOUTS = ['portable', 'hosted'] as const;
export type WorldDeliveryLayout = (typeof WORLD_DELIVERY_LAYOUTS)[number];

/** True when `value` is a recognized physical world delivery layout. */
export const isWorldDeliveryLayout = (value: unknown): value is WorldDeliveryLayout =>
  value === 'portable' || value === 'hosted';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u;
const PART_SUFFIX_RE = /\.part-\d{3,}\.bin$/u;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

const MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.glb': 'model/gltf-binary',
  '.json': 'application/json',
  '.bin': 'application/octet-stream',
});

/** Closed wire table for a single ordered byte-range part record. */
export const WORLD_DELIVERY_PART_WIRE = {
  index: wireRequired('index'),
  path: wireRequired('text'),
  offset: wireRequired('index'),
  size: wireRequired('count'),
  sha256: wireRequired('text'),
} as const satisfies WireTable;

/** Closed wire table for a single logical world file record. */
export const WORLD_DELIVERY_FILE_WIRE = {
  path: wireRequired('text'),
  mediaType: wireRequired('text'),
  size: wireRequired('index'),
  sha256: wireRequired('text'),
  parts: wireOptional('list'),
} as const satisfies WireTable;

/** Closed top-level wire table for `delivery.json`. */
export const WORLD_DELIVERY_WIRE = {
  format: wireRequired('const', WORLD_DELIVERY_FORMAT),
  version: wireRequired('const', WORLD_DELIVERY_VERSION),
  layout: wireRequired('text'),
  id: wireRequired('text'),
  generation: wireRequired('text'),
  files: wireRequired('list'),
} as const satisfies WireTable;

export interface WorldDeliveryPartRecord {
  readonly index: number;
  readonly path: string;
  readonly offset: number;
  readonly size: number;
  readonly sha256: string;
}

export interface WorldDeliveryFileRecord {
  readonly path: string;
  readonly mediaType: string;
  readonly size: number;
  readonly sha256: string;
  readonly parts?: readonly WorldDeliveryPartRecord[];
}

export interface WorldDeliveryManifest {
  readonly format: typeof WORLD_DELIVERY_FORMAT;
  readonly version: typeof WORLD_DELIVERY_VERSION;
  readonly layout: WorldDeliveryLayout;
  readonly id: string;
  readonly generation: string;
  readonly files: readonly WorldDeliveryFileRecord[];
}

export interface WorldDeliveryLimits {
  readonly maxPartBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
  readonly maxParts?: number;
}

export interface WorldDeliveryValidateOptions extends WorldDeliveryLimits {
  readonly expectedId?: string;
  readonly expectedLayout?: WorldDeliveryLayout;
  readonly expectedGeneration?: string;
}

interface ResolvedLimits {
  readonly maxPartBytes: number;
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly maxParts: number;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Resolves effective admission limits, rejecting invalid overrides. */
export const resolveWorldDeliveryLimits = (limits?: WorldDeliveryLimits): ResolvedLimits => {
  const maxPartBytes = limits?.maxPartBytes ?? WORLD_PART_MAX_BYTES;
  const maxFileBytes = limits?.maxFileBytes ?? WORLD_DELIVERY_MAX_FILE_BYTES;
  const maxFiles = limits?.maxFiles ?? WORLD_DELIVERY_MAX_FILES;
  const maxParts = limits?.maxParts ?? WORLD_DELIVERY_MAX_PARTS;
  if (
    !isWireWhole(maxPartBytes, 1) ||
    !isWireWhole(maxFileBytes, 1) ||
    !isWireWhole(maxFiles, 2) ||
    !isWireWhole(maxParts, 1)
  ) {
    throw new Error('Invalid world delivery limits');
  }
  return { maxPartBytes, maxFileBytes, maxFiles, maxParts };
};

/** True when `rel` is a safe, canonical, world-relative slash-separated path. */
export const isSafeWorldDeliveryPath = (rel: unknown): rel is string => {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes('?') || rel.includes('#')) {
    return false;
  }
  if (DRIVE_PREFIX_RE.test(rel) || CONTROL_CHAR_RE.test(rel)) return false;
  return rel.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
};

/** True when `rel` carries the reserved `.part-NNN.bin` suffix. */
export const isWorldDeliveryPartPath = (rel: string): boolean => PART_SUFFIX_RE.test(rel);

/** Canonical world-relative path for part `index` of `logicalPath`. */
export const worldDeliveryPartPath = (logicalPath: string, index: number): string =>
  `${logicalPath}.part-${String(index).padStart(3, '0')}.bin`;

/** Canonical media type for a world-relative logical path. */
export const mediaTypeForDeliveryPath = (rel: string): string => {
  const dot = rel.lastIndexOf('.');
  return (dot >= 0 && MIME_BY_EXT[rel.slice(dot).toLowerCase()]) || 'application/octet-stream';
};

/** Canonical JSON payload (without trailing newline) hashed for `generation` (no self-hashing). */
export const worldDeliveryGenerationPayload = (
  id: string,
  layout: WorldDeliveryLayout,
  files: readonly WorldDeliveryFileRecord[],
): string => {
  const encodedFiles = files.map((file) => {
    const parts = file.parts
      ? `"parts":[${file.parts
          .map(
            (p) =>
              `{"index":${p.index},"offset":${p.offset},"path":${JSON.stringify(p.path)},"sha256":${JSON.stringify(p.sha256)},"size":${p.size}}`,
          )
          .join(',')}],`
      : '';
    return `{"mediaType":${JSON.stringify(file.mediaType)},${parts}"path":${JSON.stringify(file.path)},"sha256":${JSON.stringify(file.sha256)},"size":${file.size}}`;
  });
  return `${WORLD_DELIVERY_GENERATION_DOMAIN}{"files":[${encodedFiles.join(',')}],"id":${JSON.stringify(id)},"layout":${JSON.stringify(layout)}}\n`;
};

const validateParts = (
  rawParts: unknown[],
  entryPath: string,
  entrySize: number,
  limits: ResolvedLimits,
  seenPhysical: Set<string>,
): readonly WorldDeliveryPartRecord[] => {
  if (rawParts.length === 0) {
    throw new Error(`World delivery ${entryPath} has empty parts list`);
  }
  if (rawParts.length > limits.maxParts) {
    throw new Error(
      `World delivery ${entryPath} has ${rawParts.length} parts, maximum ${limits.maxParts}`,
    );
  }
  const parts: WorldDeliveryPartRecord[] = [];
  let offset = 0;
  for (let i = 0; i < rawParts.length; i += 1) {
    const rawPart = rawParts[i];
    const err = wireRecordError(
      rawPart,
      WORLD_DELIVERY_PART_WIRE,
      `${entryPath}.parts[${i}]`,
      true,
    );
    if (err) throw new Error(`World delivery ${err}`);
    const part = rawPart as Readonly<Record<string, unknown>>;
    const partIndex = part.index as number;
    const partPath = part.path as string;
    const partOffset = part.offset as number;
    const partSize = part.size as number;
    const partSha = part.sha256 as string;
    const expectedPath = worldDeliveryPartPath(entryPath, i);
    if (!isSafeWorldDeliveryPath(partPath) || partPath !== expectedPath) {
      throw new Error(`World delivery ${entryPath} part ${i} has invalid path: ${partPath}`);
    }
    const lower = partPath.toLowerCase();
    if (seenPhysical.has(lower)) {
      throw new Error(`World delivery ${entryPath} has duplicate part path: ${partPath}`);
    }
    if (partIndex !== i) {
      throw new Error(`World delivery ${entryPath} part ${i} index ${partIndex} is out of order`);
    }
    if (partOffset !== offset) {
      throw new Error(
        `World delivery ${entryPath} part ${i} offset ${partOffset} !== expected ${offset}`,
      );
    }
    if (partSize > limits.maxPartBytes || partSize > WORLD_HOSTED_MAX_FILE_BYTES) {
      throw new Error(
        `World delivery ${entryPath} part ${i} size ${partSize} exceeds cap ${Math.min(limits.maxPartBytes, WORLD_HOSTED_MAX_FILE_BYTES)}`,
      );
    }
    if (!SHA256_HEX_RE.test(partSha)) {
      throw new Error(`World delivery ${entryPath} part ${i} has invalid sha256`);
    }
    seenPhysical.add(lower);
    offset += partSize;
    parts.push({
      index: partIndex,
      path: partPath,
      offset: partOffset,
      size: partSize,
      sha256: partSha,
    });
  }
  if (offset !== entrySize) {
    throw new Error(`World delivery ${entryPath} parts total ${offset} !== ${entrySize}`);
  }
  return parts;
};

const validateFileEntry = (
  raw: unknown,
  prevPath: string | null,
  layout: WorldDeliveryLayout,
  limits: ResolvedLimits,
  seenLogical: Set<string>,
  seenPhysical: Set<string>,
): WorldDeliveryFileRecord => {
  const err = wireRecordError(raw, WORLD_DELIVERY_FILE_WIRE, 'file', true);
  if (err) throw new Error(`World delivery ${err}`);
  const entry = raw as Readonly<Record<string, unknown>>;
  const entryPath = entry.path as string;
  const mediaType = entry.mediaType as string;
  const size = entry.size as number;
  const sha256 = entry.sha256 as string;
  if (!isSafeWorldDeliveryPath(entryPath)) {
    throw new Error(`Unsafe world delivery path: ${entryPath}`);
  }
  if (entryPath.toLowerCase() === WORLD_DELIVERY_FILE || isWorldDeliveryPartPath(entryPath)) {
    throw new Error(`Forbidden world delivery entry: ${entryPath}`);
  }
  if (prevPath !== null && compareText(prevPath, entryPath) >= 0) {
    throw new Error(`World delivery paths not strictly sorted: ${entryPath}`);
  }
  const lower = entryPath.toLowerCase();
  if (seenLogical.has(lower)) {
    throw new Error(`Duplicate world delivery logical path: ${entryPath}`);
  }
  seenLogical.add(lower);
  if (!MEDIA_TYPE_RE.test(mediaType)) {
    throw new Error(`Invalid world delivery mediaType for ${entryPath}: ${mediaType}`);
  }
  if (size > limits.maxFileBytes) {
    throw new Error(`World delivery ${entryPath} size ${size} exceeds max ${limits.maxFileBytes}`);
  }
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new Error(`Invalid world delivery sha256 for ${entryPath}`);
  }
  if (entry.parts !== undefined) {
    if (layout === 'portable') {
      throw new Error(`Portable world delivery cannot contain parts: ${entryPath}`);
    }
    const parts = validateParts(entry.parts as unknown[], entryPath, size, limits, seenPhysical);
    return { path: entryPath, mediaType, size, sha256, parts };
  }
  if (seenPhysical.has(lower)) {
    throw new Error(`Duplicate world delivery physical path: ${entryPath}`);
  }
  if (layout === 'hosted') {
    if (size > limits.maxPartBytes) {
      throw new Error(`Unsplit hosted world delivery entry exceeds part cap: ${entryPath}`);
    }
    if (size > WORLD_HOSTED_MAX_FILE_BYTES) {
      throw new Error(`Hosted world delivery file exceeds Pages cap: ${entryPath}`);
    }
  }
  seenPhysical.add(lower);
  return { path: entryPath, mediaType, size, sha256 };
};

/** Validates a raw `delivery.json` payload before exposing any record or URL. */
export const validateWorldDelivery = (
  raw: unknown,
  options?: WorldDeliveryValidateOptions,
): WorldDeliveryManifest => {
  const limits = resolveWorldDeliveryLimits(options);
  const topErr = wireRecordError(raw, WORLD_DELIVERY_WIRE, 'delivery', true);
  if (topErr) throw new Error(`World delivery ${topErr}`);
  const doc = raw as Readonly<Record<string, unknown>>;
  const layout = doc.layout;
  if (!isWorldDeliveryLayout(layout)) {
    throw new Error(`Invalid world delivery layout: ${String(layout)}`);
  }
  if (options?.expectedLayout !== undefined && layout !== options.expectedLayout) {
    throw new Error(`Unexpected world delivery layout: ${layout} !== ${options.expectedLayout}`);
  }
  const id = doc.id as string;
  const generation = doc.generation as string;
  const rawFiles = doc.files as unknown[];
  if (options?.expectedId !== undefined && id !== options.expectedId) {
    throw new Error(`Unexpected world delivery id: ${id}`);
  }
  if (!SHA256_HEX_RE.test(generation)) {
    throw new Error(`Invalid world delivery generation: ${generation}`);
  }
  if (options?.expectedGeneration !== undefined && generation !== options.expectedGeneration) {
    throw new Error(
      `Stale world delivery generation: ${generation} !== ${options.expectedGeneration}`,
    );
  }
  if (rawFiles.length === 0) {
    throw new Error('World delivery inventory has no files');
  }
  const seenLogical = new Set<string>();
  const seenPhysical = new Set<string>();
  const files: WorldDeliveryFileRecord[] = [];
  let prevPath: string | null = null;
  let physicalCount = 0;
  for (const rawEntry of rawFiles) {
    const entry = validateFileEntry(rawEntry, prevPath, layout, limits, seenLogical, seenPhysical);
    prevPath = entry.path;
    physicalCount += entry.parts ? entry.parts.length : 1;
    if (physicalCount + 1 > limits.maxFiles) {
      throw new Error(`World delivery exceeds max file count ${limits.maxFiles}`);
    }
    files.push(entry);
  }
  return {
    format: WORLD_DELIVERY_FORMAT,
    version: WORLD_DELIVERY_VERSION,
    layout,
    id,
    generation,
    files,
  };
};

/** Returns the sorted world-relative physical file paths covered by `manifest` (excluding `delivery.json`). */
export const worldDeliveryPhysicalPaths = (manifest: WorldDeliveryManifest): string[] => {
  const paths: string[] = [];
  for (const file of manifest.files) {
    if (file.parts) {
      for (const part of file.parts) paths.push(part.path);
    } else {
      paths.push(file.path);
    }
  }
  return paths.sort(compareText);
};

// --- Versioned KTX2 terrain array descriptor (`terrain-arrays.json`) ---

export const WORLD_TERRAIN_ARRAYS_FILE = 'terrain-arrays.json';
export const WORLD_TERRAIN_ARRAYS_FORMAT = 'ashfox-terrain-arrays';
export const WORLD_TERRAIN_ARRAYS_VERSION = 1;
export const WORLD_TERRAIN_ARRAYS_ENCODER_ID = 'ktx2-encoder@0.6.0';
export const WORLD_TERRAIN_ARRAYS_GENERATION_DOMAIN = 'ashfox-terrain-arrays:1\n';
export const WORLD_TERRAIN_ARRAY_SLOTS = ['base', 'mr', 'normal'] as const;
export type TerrainArraySlotId = (typeof WORLD_TERRAIN_ARRAY_SLOTS)[number];

export interface TerrainArrayProfile {
  readonly codec: 'uastc';
  readonly uastcLevel: number;
  readonly rdoScalar: number;
  readonly zstdLevel: number;
}

export const WORLD_TERRAIN_ARRAY_PROFILE: TerrainArrayProfile = Object.freeze({
  codec: 'uastc',
  uastcLevel: 0,
  rdoScalar: 0,
  zstdLevel: 12,
});

export interface TerrainArraySlotRecord {
  readonly id: TerrainArraySlotId;
  readonly path: string;
  readonly sourcePath: string;
  readonly sourceSha256: string;
  readonly srgb: boolean;
  readonly hasAlpha: boolean;
  readonly normalRenorm: boolean;
  readonly size: number;
  readonly sha256: string;
}

export interface TerrainArraysDescriptor {
  readonly format: typeof WORLD_TERRAIN_ARRAYS_FORMAT;
  readonly version: typeof WORLD_TERRAIN_ARRAYS_VERSION;
  readonly encoder: typeof WORLD_TERRAIN_ARRAYS_ENCODER_ID;
  readonly profile: TerrainArrayProfile;
  readonly generation: string;
  readonly sourceCols: number;
  readonly sourceRows: number;
  readonly tilePx: number;
  readonly layerCount: number;
  readonly mipLevels: number;
  readonly layerMap: readonly number[];
  readonly slots: readonly TerrainArraySlotRecord[];
}

export const TERRAIN_ARRAYS_PROFILE_WIRE = {
  codec: wireRequired('const', 'uastc'),
  uastcLevel: wireRequired('index'),
  rdoScalar: wireRequired('nonneg'),
  zstdLevel: wireRequired('count'),
} as const satisfies WireTable;

export const TERRAIN_ARRAYS_SLOT_WIRE = {
  id: wireRequired('text'),
  path: wireRequired('text'),
  sourcePath: wireRequired('text'),
  sourceSha256: wireRequired('text'),
  srgb: wireRequired('flag'),
  hasAlpha: wireRequired('flag'),
  normalRenorm: wireRequired('flag'),
  size: wireRequired('count'),
  sha256: wireRequired('text'),
} as const satisfies WireTable;

export const TERRAIN_ARRAYS_WIRE = {
  format: wireRequired('const', WORLD_TERRAIN_ARRAYS_FORMAT),
  version: wireRequired('const', WORLD_TERRAIN_ARRAYS_VERSION),
  encoder: wireRequired('const', WORLD_TERRAIN_ARRAYS_ENCODER_ID),
  profile: wireRequired('record'),
  generation: wireRequired('text'),
  sourceCols: wireRequired('count'),
  sourceRows: wireRequired('count'),
  tilePx: wireRequired('count'),
  layerCount: wireRequired('count'),
  mipLevels: wireRequired('count'),
  layerMap: wireRequired('list'),
  slots: wireRequired('list'),
} as const satisfies WireTable;

const SLOT_SEMANTICS: Readonly<
  Record<TerrainArraySlotId, { readonly srgb: boolean; readonly normalRenorm: boolean }>
> = Object.freeze({
  base: Object.freeze({ srgb: true, normalRenorm: false }),
  mr: Object.freeze({ srgb: false, normalRenorm: false }),
  normal: Object.freeze({ srgb: false, normalRenorm: true }),
});

const TERRAIN_KTX2_MAGIC = [
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
] as const;

/** Canonical JSON payload (domain-prefixed, no self-hashing) for `terrain-arrays.json` generation. */
export const terrainArraysGenerationPayload = (
  input: Omit<TerrainArraysDescriptor, 'generation'>,
): string => {
  const p = input.profile;
  const profileJson = `{"codec":${JSON.stringify(p.codec)},"rdoScalar":${p.rdoScalar},"uastcLevel":${p.uastcLevel},"zstdLevel":${p.zstdLevel}}`;
  const slotsJson = input.slots
    .map(
      (s) =>
        `{"hasAlpha":${s.hasAlpha},"id":${JSON.stringify(s.id)},"normalRenorm":${s.normalRenorm},"path":${JSON.stringify(s.path)},"sha256":${JSON.stringify(s.sha256)},"size":${s.size},"sourcePath":${JSON.stringify(s.sourcePath)},"sourceSha256":${JSON.stringify(s.sourceSha256)},"srgb":${s.srgb}}`,
    )
    .join(',');
  return (
    `${WORLD_TERRAIN_ARRAYS_GENERATION_DOMAIN}` +
    `{"encoder":${JSON.stringify(input.encoder)},` +
    `"layerCount":${input.layerCount},` +
    `"layerMap":[${input.layerMap.join(',')}],` +
    `"mipLevels":${input.mipLevels},` +
    `"profile":${profileJson},` +
    `"slots":[${slotsJson}],` +
    `"sourceCols":${input.sourceCols},` +
    `"sourceRows":${input.sourceRows},` +
    `"tilePx":${input.tilePx}}\n`
  );
};

const validateSlotRecord = (
  raw: unknown,
  expectedId: TerrainArraySlotId,
  seenPaths: Set<string>,
): TerrainArraySlotRecord => {
  const err = wireRecordError(raw, TERRAIN_ARRAYS_SLOT_WIRE, `slot.${expectedId}`, true);
  if (err) throw new Error(`Terrain arrays ${err}`);
  const rec = raw as Readonly<Record<string, unknown>>;
  if (rec.id !== expectedId) {
    throw new Error(
      `Terrain arrays slot order mismatch: got ${String(rec.id)}, expected ${expectedId}`,
    );
  }
  const slotPath = rec.path as string;
  const sourcePath = rec.sourcePath as string;
  const size = rec.size as number;
  const sha = rec.sha256 as string;
  const sourceSha = rec.sourceSha256 as string;
  const srgb = rec.srgb as boolean;
  const hasAlpha = rec.hasAlpha as boolean;
  const normalRenorm = rec.normalRenorm as boolean;
  if (!isSafeWorldDeliveryPath(slotPath) || !slotPath.toLowerCase().endsWith('.ktx2')) {
    throw new Error(`Unsafe terrain array KTX2 path: ${slotPath}`);
  }
  if (!isSafeWorldDeliveryPath(sourcePath) || !sourcePath.toLowerCase().endsWith('.png')) {
    throw new Error(`Unsafe terrain array source PNG path: ${sourcePath}`);
  }
  const lower = slotPath.toLowerCase();
  if (seenPaths.has(lower)) {
    throw new Error(`Duplicate terrain array path: ${slotPath}`);
  }
  seenPaths.add(lower);
  if (size > WORLD_DELIVERY_MAX_FILE_BYTES) {
    throw new Error(
      `Terrain array ${slotPath} exceeds ${WORLD_DELIVERY_MAX_FILE_BYTES} byte cap: ${size}`,
    );
  }
  if (!SHA256_HEX_RE.test(sha) || !SHA256_HEX_RE.test(sourceSha)) {
    throw new Error(`Invalid terrain array sha256 for ${expectedId}`);
  }
  const sem = SLOT_SEMANTICS[expectedId];
  if (srgb !== sem.srgb || normalRenorm !== sem.normalRenorm) {
    throw new Error(`Invalid channel semantics for terrain array slot ${expectedId}`);
  }
  return {
    id: expectedId,
    path: slotPath,
    sourcePath,
    sourceSha256: sourceSha,
    srgb,
    hasAlpha,
    normalRenorm,
    size,
    sha256: sha,
  };
};

/** Validates a raw `terrain-arrays.json` descriptor, failing closed on any schema or bound error. */
export const validateTerrainArraysDescriptor = (
  raw: unknown,
  options?: { readonly expectedGeneration?: string },
): TerrainArraysDescriptor => {
  const err = wireRecordError(raw, TERRAIN_ARRAYS_WIRE, 'terrainArrays', true);
  if (err) throw new Error(`Terrain arrays ${err}`);
  const doc = raw as Readonly<Record<string, unknown>>;
  const pErr = wireRecordError(
    doc.profile,
    TERRAIN_ARRAYS_PROFILE_WIRE,
    'terrainArrays.profile',
    true,
  );
  if (pErr) throw new Error(`Terrain arrays ${pErr}`);
  const rawProf = doc.profile as Readonly<Record<string, unknown>>;
  const uastcLevel = rawProf.uastcLevel as number;
  const rdoScalar = rawProf.rdoScalar as number;
  const zstdLevel = rawProf.zstdLevel as number;
  if (uastcLevel > 4 || zstdLevel > 22) {
    throw new Error(`Invalid terrain array encoder profile bounds`);
  }
  const generation = doc.generation as string;
  if (!SHA256_HEX_RE.test(generation)) {
    throw new Error(`Invalid terrain array generation: ${generation}`);
  }
  if (options?.expectedGeneration !== undefined && generation !== options.expectedGeneration) {
    throw new Error(
      `Stale terrain array generation: ${generation} !== ${options.expectedGeneration}`,
    );
  }
  const sourceCols = doc.sourceCols as number;
  const sourceRows = doc.sourceRows as number;
  const tilePx = doc.tilePx as number;
  const layerCount = doc.layerCount as number;
  const mipLevels = doc.mipLevels as number;
  const capacity = sourceCols * sourceRows;
  if (layerCount > capacity) {
    throw new Error(`Terrain array layerCount ${layerCount} exceeds grid capacity ${capacity}`);
  }
  if (mipLevels !== Math.floor(Math.log2(tilePx)) + 1) {
    throw new Error(`Terrain array mipLevels ${mipLevels} does not match tilePx ${tilePx}`);
  }
  const rawMap = doc.layerMap as unknown[];
  if (rawMap.length !== layerCount) {
    throw new Error(`Terrain array layerMap length ${rawMap.length} !== ${layerCount}`);
  }
  const layerMap: number[] = [];
  for (let i = 0; i < rawMap.length; i += 1) {
    const idx = rawMap[i];
    if (!isWireWhole(idx, 0) || (idx as number) >= capacity) {
      throw new Error(`Invalid terrain array layerMap[${i}]: ${String(idx)}`);
    }
    const slot = idx as number;
    if (i > 0 && slot <= layerMap[i - 1]!) {
      throw new Error(`Terrain array layerMap not strictly sorted at index ${i}`);
    }
    layerMap.push(slot);
  }
  const rawSlots = doc.slots as unknown[];
  if (rawSlots.length !== WORLD_TERRAIN_ARRAY_SLOTS.length) {
    throw new Error(
      `Terrain array slots count ${rawSlots.length} !== ${WORLD_TERRAIN_ARRAY_SLOTS.length}`,
    );
  }
  const seenPaths = new Set<string>();
  const slots = WORLD_TERRAIN_ARRAY_SLOTS.map((id, i) =>
    validateSlotRecord(rawSlots[i], id, seenPaths),
  );
  return {
    format: WORLD_TERRAIN_ARRAYS_FORMAT,
    version: WORLD_TERRAIN_ARRAYS_VERSION,
    encoder: WORLD_TERRAIN_ARRAYS_ENCODER_ID,
    profile: { codec: 'uastc', uastcLevel, rdoScalar, zstdLevel },
    generation,
    sourceCols,
    sourceRows,
    tilePx,
    layerCount,
    mipLevels,
    layerMap,
    slots,
  };
};

/** Validates KTX2 v2.0 header fields and level byte ranges against descriptor expectations. */
export const validateKtx2Header = (
  bytes: Uint8Array,
  expected: { readonly tilePx: number; readonly layerCount: number; readonly mipLevels: number },
): void => {
  if (bytes.byteLength < 80) throw new Error('Truncated KTX2 header');
  for (let i = 0; i < TERRAIN_KTX2_MAGIC.length; i += 1) {
    if (bytes[i] !== TERRAIN_KTX2_MAGIC[i]) throw new Error('Invalid KTX2 magic identifier');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelWidth = view.getUint32(20, true);
  const pixelHeight = view.getUint32(24, true);
  const pixelDepth = view.getUint32(28, true);
  const layerCount = view.getUint32(32, true);
  const faceCount = view.getUint32(36, true);
  const levelCount = view.getUint32(40, true);
  const supercompression = view.getUint32(44, true);
  if (
    pixelWidth !== expected.tilePx ||
    pixelHeight !== expected.tilePx ||
    pixelDepth !== 0 ||
    layerCount !== expected.layerCount ||
    faceCount !== 1 ||
    levelCount !== expected.mipLevels
  ) {
    throw new Error(
      `KTX2 header mismatch: ${pixelWidth}x${pixelHeight}x${layerCount} faces=${faceCount} levels=${levelCount}`,
    );
  }
  if (supercompression !== 0 && supercompression !== 2) {
    throw new Error(`Unsupported KTX2 supercompression scheme: ${supercompression}`);
  }
  const indexEnd = 80 + levelCount * 24;
  if (indexEnd > bytes.byteLength) throw new Error('Truncated KTX2 level index');
  for (let lv = 0; lv < levelCount; lv += 1) {
    const off = 80 + lv * 24;
    const byteOffset = Number(view.getBigUint64(off, true));
    const byteLength = Number(view.getBigUint64(off + 8, true));
    if (
      !Number.isSafeInteger(byteOffset) ||
      !Number.isSafeInteger(byteLength) ||
      byteLength === 0 ||
      byteOffset + byteLength > bytes.byteLength
    ) {
      throw new Error(`Invalid KTX2 level[${lv}] range`);
    }
  }
};
