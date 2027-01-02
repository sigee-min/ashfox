import { isDeliveryPath } from '@ashfox/engine-core/exports/nonWorld';
import { compareText, deterministicZipEntries, encodeUtf8 } from '@ashfox/internal-contracts';
import { zipSync, type Zippable } from 'fflate';
import { assertAssetArtifactBudget, assertBundleFileSize } from '../bundle/budget';
import { BuildFailure, type Artifact } from '../bundle/contract';
// Stored ZIP: local header (30), central directory header (46), two UTF-8 names,
// and one end-of-central-directory record (22). No extras, comments or data descriptors.
// The counts of that record have 16 bits: from 65,535 entries on, the Zip64 end record (56)
// and its locator (20) come before it and hold them.
const ZIP64_ENTRIES = 0xffff;
const ZIP64_BYTES = 76;

const storedZipSize = (files: readonly Artifact[]): number =>
  files.reduce(
    (size, file) => size + 76 + 2 * encodeUtf8(file.path).length + file.bytes.byteLength,
    files.length < ZIP64_ENTRIES ? 22 : 22 + ZIP64_BYTES,
  );

/** fflate writes no Zip64 records and truncates the counts without an error. */
const withZip64End = (zip: Uint8Array, files: readonly Artifact[]): Uint8Array => {
  const end = zip.length - 22;
  const size = files.reduce((sum, file) => sum + 46 + encodeUtf8(file.path).length, 0);
  const out = new Uint8Array(zip.length + ZIP64_BYTES);
  out.set(zip.subarray(0, end));
  const view = new DataView(out.buffer);
  const u32 = (at: number, value: number) => view.setUint32(end + at, value, true);
  const u64 = (at: number, value: number) => view.setBigUint64(end + at, BigInt(value), true);
  u32(0, 0x06064b50);
  u64(4, 44);
  view.setUint16(end + 12, 45, true);
  view.setUint16(end + 14, 45, true);
  u64(24, files.length);
  u64(32, files.length);
  u64(40, size);
  u64(48, end - size);
  u32(56, 0x07064b50);
  u64(64, end);
  u32(72, 1);
  u32(76, 0x06054b50);
  u32(84, 0xffffffff);
  u32(88, size);
  u32(92, end - size);
  return out;
};

/** Stable folder and optional ZIP; no host paths or timestamps in archive bytes. */
export const archivePack = (
  name: string,
  root: string,
  archive: boolean,
  files: readonly Artifact[],
  precedingAssetFiles: number,
): readonly Artifact[] => {
  assertAssetArtifactBudget(files, precedingAssetFiles, archive ? 1 : 0, name);
  const ordered = [...files].sort((a, b) => compareText(a.path, b.path)),
    paths = new Set<string>();
  for (const file of ordered) {
    const key = file.path.toLowerCase();
    if (!isDeliveryPath(file.path) || paths.has(key))
      throw new BuildFailure('pack.collision', `${name}: ${file.path}`);
    paths.add(key);
  }
  for (const file of ordered) {
    const parts = file.path.toLowerCase().split('/');
    parts.pop();
    while (parts.length) {
      if (paths.has(parts.join('/')))
        throw new BuildFailure('pack.collision', `${name}: file/directory conflict ${file.path}`);
      parts.pop();
    }
  }
  if (archive) assertBundleFileSize(storedZipSize(ordered), `${name}.zip`);
  const result = ordered.map((f) => ({
    path: `${root}/${f.path}`,
    get bytes() {
      return f.bytes;
    },
  }));
  if (archive) {
    const entries: Zippable = deterministicZipEntries(
      ordered.map((f) => [f.path, f.bytes] as const),
      { level: 0, os: 0, attrs: 0 },
    );
    const zip = zipSync(entries);
    const bytes = ordered.length < ZIP64_ENTRIES ? zip : withZip64End(zip, ordered);
    result.push({ path: `${name}.zip`, bytes });
  }
  return result;
};
