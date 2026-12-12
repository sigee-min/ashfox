import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { addIssue, type Location } from './canonicalSupport';
import type { InstantiatedBone } from './ir';

export interface BoneIndex {
  readonly byId: ReadonlyMap<string, InstantiatedBone>;
  readonly semanticToId: ReadonlyMap<string, string>;
}

export const boneLocation = (bone: InstantiatedBone): Location => ({
  path: bone.sourcePath,
  span: bone.span,
});

const hasBoneIdentity = (bone: InstantiatedBone): boolean =>
  typeof bone.id === 'string' &&
  bone.id.length > 0 &&
  typeof bone.semanticJoint === 'string' &&
  bone.semanticJoint.length > 0;

const indexBone = (
  bone: InstantiatedBone,
  byId: Map<string, InstantiatedBone>,
  semanticToId: Map<string, string>,
  diagnostics: AssetDiagnostic[],
): void => {
  const location = boneLocation(bone);
  if (byId.has(bone.id)) {
    addIssue(
      diagnostics,
      location,
      'asset.duplicate-bone-id',
      `Bone identifier "${bone.id}" is declared more than once.`,
    );
  } else byId.set(bone.id, bone);
  if (semanticToId.has(bone.semanticJoint)) {
    addIssue(
      diagnostics,
      location,
      'asset.duplicate-semantic-joint',
      `Semantic joint "${bone.semanticJoint}" is ambiguous.`,
    );
  } else semanticToId.set(bone.semanticJoint, bone.id);
};

/** Index identities in declaration order so duplicates point to the later source. */
export const indexBones = (
  bones: readonly InstantiatedBone[],
  diagnostics: AssetDiagnostic[],
): BoneIndex => {
  const byId = new Map<string, InstantiatedBone>();
  const semanticToId = new Map<string, string>();
  for (const bone of bones) {
    if (hasBoneIdentity(bone)) {
      indexBone(bone, byId, semanticToId, diagnostics);
      continue;
    }
    addIssue(
      diagnostics,
      boneLocation(bone),
      'asset.invalid-bone-id',
      'Canonical bones require non-empty semantic and emitted identifiers.',
    );
  }
  return { byId, semanticToId };
};
