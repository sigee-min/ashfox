import { compareText, encodeUtf8 } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import { sha256ByteDigest, sha256Digest } from '../../provenance/digest';

import {
  ASHFOX_MODEL_GRAMMAR,
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  type AuthoredAssetWorkspace,
  type Sha256Digest,
  type WorkspaceAbiExport,
} from './contract';
import { assertWellFormedSourceText } from './path';
import { projectPbrAssetDigests } from './pbrAssets';

const digest = (value: string): Sha256Digest => sha256Digest(value) as Sha256Digest;

/** The one build-key formula: an entry closure under the current compiler fingerprint. */
export const computeEntryBuildKey = (closureHash: Sha256Digest): Sha256Digest =>
  digest(
    canonicalJsonString({
      format: 'ashfox-build-key',
      version: 1,
      grammar: ASHFOX_MODEL_GRAMMAR,
      compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
      closureHash,
    }),
  );

export const computeSourceContentHash = (source: string): Sha256Digest => {
  const checked = assertWellFormedSourceText(source);
  return sha256ByteDigest(encodeUtf8(checked)) as Sha256Digest;
};

/** Hash only ABI supplied by the compiler's parsed/typed module HIR. */
export const computeModuleInterfaceHash = (
  packageName: string,
  subpath: string,
  abi: readonly WorkspaceAbiExport[],
  importedInterfaceHashes: readonly Sha256Digest[] = [],
): Sha256Digest =>
  digest(
    canonicalJsonString({
      abiVersion: 1,
      packageName,
      subpath,
      exports: [...abi].sort(
        (a, b) => compareText(a.name, b.name) || compareText(a.signature, b.signature),
      ),
      imports: [...importedInterfaceHashes].sort(),
    }),
  );

// Graph ingress owns the canonical order of files, manifest declarations, and PBR assets.
export const computeWorkspaceHash = ({
  files,
  manifest,
  assets,
}: AuthoredAssetWorkspace): Sha256Digest =>
  digest(
    canonicalJsonString(
      assets?.length
        ? { files, manifest, assets: projectPbrAssetDigests(assets) }
        : { files, manifest },
    ),
  );
