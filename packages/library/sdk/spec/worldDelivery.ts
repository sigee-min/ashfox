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
