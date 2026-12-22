import { compareText, encodeUtf8 } from '@ashfox/internal-contracts';
import {
  WORLD_DELIVERY_FILE,
  WORLD_DELIVERY_FORMAT,
  WORLD_DELIVERY_VERSION,
  isSafeWorldDeliveryPath,
  isWorldDeliveryPartPath,
  mediaTypeForDeliveryPath,
  resolveWorldDeliveryLimits,
  validateWorldDelivery,
  worldDeliveryPartPath,
  type WorldDeliveryFileRecord,
  type WorldDeliveryLimits,
  type WorldDeliveryManifest,
  type WorldDeliveryPartRecord,
} from '../../../../library/sdk/spec/worldDelivery';
import { digest, json } from '../../shared/digest';
import { BuildFailure, type Artifact } from '../contract';
import { worldDeliveryGenerationOf } from '../receipt';

interface WorldDeliverySourceFile extends Artifact {
  readonly sha256?: string;
}

interface WorldDeliveryEmittedFile extends Artifact {
  readonly sha256: string;
}

interface WorldDeliveryBundleOutput {
  readonly manifest: WorldDeliveryManifest;
  readonly files: readonly WorldDeliveryEmittedFile[];
}

const normalizeSourceFiles = (
  files: readonly WorldDeliverySourceFile[],
  owner: string,
): WorldDeliverySourceFile[] => {
  const seen = new Set<string>();
  const normalized = files.map((file) => {
    if (
      !isSafeWorldDeliveryPath(file.path) ||
      file.path.toLowerCase() === WORLD_DELIVERY_FILE ||
      isWorldDeliveryPartPath(file.path)
    ) {
      throw new BuildFailure('export.path', `${owner}: unsafe world delivery path ${file.path}`, 3);
    }
    const lower = file.path.toLowerCase();
    if (seen.has(lower)) {
      throw new BuildFailure('export.collision', `${owner}: duplicate world path ${file.path}`, 3);
    }
    seen.add(lower);
    return file;
  });
  return normalized.sort((a, b) => compareText(a.path, b.path));
};

const splitFileIntoParts = (
  file: WorldDeliverySourceFile,
  maxPartBytes: number,
  maxParts: number,
  emitted: WorldDeliveryEmittedFile[],
): readonly WorldDeliveryPartRecord[] => {
  const partCount = Math.ceil(file.bytes.byteLength / maxPartBytes);
  if (partCount > maxParts) {
    throw new BuildFailure(
      'output.budget',
      `${file.path}: requires ${partCount} parts, maximum ${maxParts}`,
      3,
    );
  }
  const parts: WorldDeliveryPartRecord[] = [];
  for (
    let offset = 0, index = 0;
    offset < file.bytes.byteLength;
    offset += maxPartBytes, index += 1
  ) {
    const end = Math.min(offset + maxPartBytes, file.bytes.byteLength);
    const slice = file.bytes.subarray(offset, end);
    const partPath = worldDeliveryPartPath(file.path, index);
    const partSha = digest(slice);
    emitted.push({ path: partPath, bytes: slice, sha256: partSha });
    parts.push({ index, path: partPath, offset, size: slice.byteLength, sha256: partSha });
  }
  return parts;
};

/**
 * Emits a deterministic, generation-bound world `delivery.json` inventory, keeping
 * every logical file intact for direct URI references while also emitting ordered,
 * bounded `.part-NNN.bin` slices for files larger than `maxPartBytes`. Validates the
 * manifest against the canonical spec contract before returning.
 */
export const buildWorldDeliveryArtifacts = (
  id: string,
  files: readonly WorldDeliverySourceFile[],
  limits?: WorldDeliveryLimits,
): WorldDeliveryBundleOutput => {
  const resolved = resolveWorldDeliveryLimits(limits);
  const sorted = normalizeSourceFiles(files, id);
  const emitted: WorldDeliveryEmittedFile[] = [];
  const records: WorldDeliveryFileRecord[] = [];
  for (const file of sorted) {
    const size = file.bytes.byteLength;
    if (size > resolved.maxFileBytes) {
      throw new BuildFailure(
        'output.budget',
        `${id}: ${file.path} has ${size} bytes, maximum ${resolved.maxFileBytes}`,
        3,
      );
    }
    const sha256 = file.sha256 ?? digest(file.bytes);
    const mediaType = mediaTypeForDeliveryPath(file.path);
    emitted.push({ path: file.path, bytes: file.bytes, sha256 });
    if (size <= resolved.maxPartBytes) {
      records.push({ path: file.path, mediaType, size, sha256 });
    } else {
      const parts = splitFileIntoParts(file, resolved.maxPartBytes, resolved.maxParts, emitted);
      records.push({ path: file.path, mediaType, size, sha256, parts });
    }
    if (emitted.length + 1 > resolved.maxFiles) {
      throw new BuildFailure(
        'output.budget',
        `${id}: world delivery exceeds maximum ${resolved.maxFiles} files`,
        3,
      );
    }
  }
  const generation = worldDeliveryGenerationOf(id, records);
  const manifest = validateWorldDelivery(
    {
      format: WORLD_DELIVERY_FORMAT,
      version: WORLD_DELIVERY_VERSION,
      id,
      generation,
      files: records,
    },
    { ...resolved, expectedId: id, expectedGeneration: generation },
  );
  const manifestBytes = encodeUtf8(json(manifest));
  if (manifestBytes.byteLength > resolved.maxFileBytes) {
    throw new BuildFailure(
      'output.budget',
      `${id}: ${WORLD_DELIVERY_FILE} has ${manifestBytes.byteLength} bytes, maximum ${resolved.maxFileBytes}`,
      3,
    );
  }
  emitted.push({ path: WORLD_DELIVERY_FILE, bytes: manifestBytes, sha256: digest(manifestBytes) });
  return { manifest, files: emitted };
};
