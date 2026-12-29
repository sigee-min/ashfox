import { isDeliveryPath } from '@ashfox/engine-core/exports/nonWorld';
import { compareText, deterministicZipEntries, encodeUtf8 } from '@ashfox/internal-contracts';
import { zipSync, type Zippable } from 'fflate';
import { assertAssetArtifactBudget, assertBundleFileSize } from '../bundle/budget';
import { BuildFailure, type Artifact } from '../bundle/contract';
// Stored ZIP: local header (30), central directory header (46), two UTF-8 names,
// and one end-of-central-directory record (22). No extras, comments or data descriptors.
const storedZipSize = (files: readonly Artifact[]): number =>
  files.reduce(
    (size, file) => size + 76 + 2 * encodeUtf8(file.path).length + file.bytes.byteLength,
    22,
  );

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
    result.push({ path: `${name}.zip`, bytes: zipSync(entries) });
  }
  return result;
};
