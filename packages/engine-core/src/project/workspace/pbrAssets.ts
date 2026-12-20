import { compareText, isClosedContractRecord } from '@ashfox/internal-contracts';
import { MAX_PBR_MAP_BYTES } from '../../../../library/sdk/spec/surface';
import { sha256ByteDigest } from '../../provenance/digest';
import { errorDiagnostic, type SourceRef, type WorkspaceDiagnostic } from './diagnostic';
import { normalizeLogicalPath } from './path';

type Sha256Digest = `sha256:${string}`;

/** Binary PBR PNG texture asset carried inside a closed workspace input. */
export interface WorkspacePbrAsset {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sha256: Sha256Digest;
}

interface PbrAssetDigestEntry {
  readonly path: string;
  readonly sha256: Sha256Digest;
  readonly byteLength: number;
}

export interface PbrAssetMapRef {
  readonly field: 'albedo' | 'normal' | 'height' | 'orm';
  readonly path: string;
  readonly ownerFile: string;
  readonly textureId: string;
  readonly source?: SourceRef;
}

const PNG_EXT_RE = /\.png$/iu;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu;

/** Validates a project-relative PNG texture path without filesystem access. */
const validatePbrMapPath = (rawPath: string, maxCodeUnits = 240): string => {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('PBR map path must be a non-empty project-relative .png path.');
  }
  if (URL_SCHEME_RE.test(rawPath)) {
    throw new Error(`PBR map path must be project-relative (no URI scheme): ${rawPath}`);
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || rawPath.includes('\\')) {
    throw new Error(`PBR map path must be relative with forward slashes: ${rawPath}`);
  }
  const normalized = normalizeLogicalPath(rawPath, maxCodeUnits);
  if (!PNG_EXT_RE.test(normalized)) {
    throw new Error(`PBR map path must end with .png: ${rawPath}`);
  }
  return normalized;
};

/** Resolves a relative PNG path against an importing module path, failing on escape. */
export const resolveRelativePbrMapPath = (
  importerPath: string,
  rawPath: string,
  root = '',
  maxCodeUnits = 240,
): string => {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('PBR map path must be a non-empty project-relative .png path.');
  }
  if (URL_SCHEME_RE.test(rawPath) || rawPath.startsWith('/') || rawPath.includes('\\')) {
    throw new Error(`PBR map path escapes project root: ${rawPath}`);
  }
  if (!rawPath.startsWith('./') && !rawPath.startsWith('../')) {
    return validatePbrMapPath(rawPath, maxCodeUnits);
  }
  const base = importerPath.split('/');
  base.pop();
  for (const segment of rawPath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (base.length === 0) throw new Error(`PBR map path escapes project root: ${rawPath}`);
      base.pop();
    } else {
      base.push(segment);
    }
  }
  const joined = base.join('/');
  if (root.length > 0 && !joined.startsWith(`${root}/`)) {
    throw new Error(`PBR map path escapes package root ${root}: ${rawPath}`);
  }
  return validatePbrMapPath(joined, maxCodeUnits);
};

/** Hashes raw PNG bytes deterministically with SHA-256. */
const hashPbrAssetBytes = (bytes: Uint8Array): Sha256Digest =>
  sha256ByteDigest(bytes) as Sha256Digest;

/** Validates and freezes workspace binary PBR PNG assets sorted by logical path. */
export const validateWorkspacePbrAssets = (
  rawAssets: unknown,
  maxCodeUnits = 240,
  maxBytesPerAsset = MAX_PBR_MAP_BYTES,
): readonly WorkspacePbrAsset[] => {
  if (rawAssets === undefined) return Object.freeze([]);
  if (!Array.isArray(rawAssets)) {
    throw new Error('Workspace assets must be an array of { path, bytes } entries.');
  }
  const seen = new Set<string>();
  const out: WorkspacePbrAsset[] = [];
  for (const item of rawAssets) {
    if (!isClosedContractRecord(item)) {
      throw new Error('Workspace asset entry must be a plain object with path and bytes.');
    }
    const keys = Object.keys(item);
    const allowed = keys.every((k) => k === 'path' || k === 'bytes' || k === 'sha256');
    if (!allowed || typeof item.path !== 'string' || !(item.bytes instanceof Uint8Array)) {
      throw new Error('Workspace asset entry requires string path and Uint8Array bytes.');
    }
    const path = validatePbrMapPath(item.path, maxCodeUnits);
    const folded = path.toLowerCase();
    if (seen.has(folded)) {
      throw new Error(`Duplicate workspace PBR asset path: ${path}`);
    }
    seen.add(folded);
    if (item.bytes.byteLength === 0) {
      throw new Error(`Workspace PBR asset is empty: ${path}`);
    }
    if (item.bytes.byteLength > maxBytesPerAsset) {
      throw new Error(
        `Workspace PBR asset exceeds ${maxBytesPerAsset} byte budget (${item.bytes.byteLength} bytes): ${path}`,
      );
    }
    const sha256 = hashPbrAssetBytes(item.bytes);
    if (typeof item.sha256 === 'string' && item.sha256 !== sha256) {
      throw new Error(`Workspace PBR asset digest mismatch for ${path}.`);
    }
    const copy = item.bytes.slice();
    out.push(Object.freeze({ path, bytes: copy, sha256 }));
  }
  out.sort((a, b) => compareText(a.path, b.path));
  return Object.freeze(out);
};

/** Canonical hash-ready summary list for workspace hash and closure projection. */
export const projectPbrAssetDigests = (
  assets: readonly WorkspacePbrAsset[] | undefined,
): readonly PbrAssetDigestEntry[] =>
  !assets?.length
    ? []
    : [...assets]
        .sort((a, b) => compareText(a.path, b.path))
        .map((a) => ({ path: a.path, sha256: a.sha256, byteLength: a.bytes.byteLength }));

/** Builds a path lookup map from validated workspace PBR assets. */
export const indexWorkspacePbrAssets = (
  assets: readonly WorkspacePbrAsset[] | undefined,
): ReadonlyMap<string, WorkspacePbrAsset> => {
  const map = new Map<string, WorkspacePbrAsset>();
  if (!assets) return map;
  for (const asset of assets) map.set(asset.path, asset);
  return map;
};

/** Validates that a PBR map path exists in the workspace asset index and returns a diagnostic if not. */
export const resolveAssetRef = (
  importerPath: string,
  rawPath: string,
  packageRoot: string,
  assetsByPath: ReadonlyMap<string, WorkspacePbrAsset>,
  source?: SourceRef,
): WorkspacePbrAsset | WorkspaceDiagnostic => {
  let resolved: string;
  try {
    resolved = resolveRelativePbrMapPath(importerPath, rawPath, packageRoot);
  } catch (error) {
    return errorDiagnostic(
      'workspace.asset.invalid_path',
      error instanceof Error ? error.message : String(error),
      source,
    );
  }
  const asset = assetsByPath.get(resolved);
  if (!asset) {
    return errorDiagnostic(
      'workspace.asset.missing',
      `Referenced PBR map is missing from workspace assets: ${resolved}.`,
      source,
    );
  }
  return asset;
};
