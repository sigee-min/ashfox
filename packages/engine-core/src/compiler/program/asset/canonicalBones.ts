import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { EntityId, Vec3 } from '../../../model/identity';
import {
  boneTransformMatchesCanonicalFrame,
  sealCanonicalBoneFrame,
  type BoneNode,
} from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { composeAssetFrames, type AssetExactFrame } from './frame';
import { identityTypedFrame } from './hirFrames';
import { lowerAssetFrameToBoneTransform } from './frameLower';
import type { InstantiatedBone } from './ir';
import { addIssue, vector, type Location } from './canonicalSupport';

export interface BoneIndex {
  readonly byId: ReadonlyMap<string, InstantiatedBone>;
  readonly semanticToId: ReadonlyMap<string, string>;
}

const boneLocation = (bone: InstantiatedBone): Location => ({
  path: bone.sourcePath,
  span: bone.span,
});

/** Index identities in declaration order so duplicates point to the later source. */
const indexBones = (
  bones: readonly InstantiatedBone[],
  diagnostics: AssetDiagnostic[],
): BoneIndex => {
  const byId = new Map<string, InstantiatedBone>();
  const semanticToId = new Map<string, string>();
  for (const bone of bones) {
    const location = boneLocation(bone);
    if (
      typeof bone.id !== 'string' ||
      bone.id.length === 0 ||
      typeof bone.semanticJoint !== 'string' ||
      bone.semanticJoint.length === 0
    ) {
      addIssue(
        diagnostics,
        location,
        'asset.invalid-bone-id',
        'Canonical bones require non-empty semantic and emitted identifiers.',
      );
      continue;
    }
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
  }
  return { byId, semanticToId };
};

interface BonePlan {
  readonly bones: readonly BoneNode[];
  readonly roots: readonly EntityId[];
  readonly index: BoneIndex;
}

type BoneParents = Map<string, string | null>;

const axis = (source: Vec3): Vec3 => vector(source[0], source[1], source[2]);

const makeCanonicalFrame = (
  bone: InstantiatedBone,
  rotation: Vec3,
  origin: Vec3,
): Readonly<NonNullable<BoneNode['canonicalFrame']>> =>
  freeze({
    origin,
    xAxis: axis(bone.parentRestFrame.xAxis),
    yAxis: axis(bone.parentRestFrame.yAxis),
    zAxis: axis(bone.parentRestFrame.zAxis),
    determinant: bone.parentRestFrame.determinant,
    rotation,
  });

const lowerBone = (
  bone: InstantiatedBone,
  parentId: string | null,
  canonicalLayout: AssetExactFrame,
  diagnostics: AssetDiagnostic[],
): BoneNode | null => {
  const location = boneLocation(bone);
  const transform = lowerAssetFrameToBoneTransform(canonicalLayout);
  if (transform === null) {
    addIssue(
      diagnostics,
      location,
      'asset.invalid-rest-frame',
      `Bone "${bone.semanticJoint}" has no canonical transform.`,
    );
    return null;
  }
  const origin = vector(transform.pivot[0], transform.pivot[1], transform.pivot[2]);
  const rotation = vector(transform.rotation[0], transform.rotation[1], transform.rotation[2]);
  const node: BoneNode = {
    id: bone.id as EntityId,
    kind: 'bone',
    name: bone.semanticJoint,
    parentId: parentId as EntityId | null,
    transform,
    visible: true,
    canonicalFrame: makeCanonicalFrame(bone, rotation, origin),
  };
  sealCanonicalBoneFrame(node);
  if (!boneTransformMatchesCanonicalFrame(node)) {
    addIssue(
      diagnostics,
      location,
      'asset.canonical-frame',
      `Bone "${bone.semanticJoint}" failed canonical frame sealing.`,
    );
    return null;
  }
  return node;
};

const resolveParent = (
  bone: InstantiatedBone,
  index: BoneIndex,
  diagnostics: AssetDiagnostic[],
): string | null => {
  if (bone.parentId === null) return null;
  const parent = index.semanticToId.get(bone.parentId) ?? index.byId.get(bone.parentId)?.id;
  if (parent !== undefined) return parent;
  addIssue(
    diagnostics,
    boneLocation(bone),
    'asset.missing-bone-parent',
    `Bone "${bone.id}" names missing parent "${bone.parentId}".`,
  );
  return null;
};

const resolveParents = (index: BoneIndex, diagnostics: AssetDiagnostic[]): BoneParents => {
  const parents: BoneParents = new Map();
  for (const bone of index.byId.values()) {
    if (bone.parentId !== null && typeof bone.parentId !== 'string') {
      addIssue(
        diagnostics,
        boneLocation(bone),
        'asset.invalid-bone-parent',
        `Bone "${bone.id}" has an invalid parent identifier.`,
      );
      continue;
    }
    parents.set(bone.id, resolveParent(bone, index, diagnostics));
  }
  return parents;
};

const visitBoneAncestry = (
  id: string,
  state: Map<string, 0 | 1 | 2>,
  byId: ReadonlyMap<string, InstantiatedBone>,
  parents: BoneParents,
  diagnostics: AssetDiagnostic[],
): void => {
  const current = state.get(id);
  if (current === 1) {
    addIssue(
      diagnostics,
      boneLocation(byId.get(id)!),
      'asset.bone-cycle',
      'Canonical bone parents must form an acyclic tree.',
    );
    return;
  }
  if (current === 2) return;
  state.set(id, 1);
  const parent = parents.get(id);
  if (parent !== null && parent !== undefined) {
    visitBoneAncestry(parent, state, byId, parents, diagnostics);
  }
  state.set(id, 2);
};

const reportBoneCycles = (
  byId: ReadonlyMap<string, InstantiatedBone>,
  parents: BoneParents,
  diagnostics: AssetDiagnostic[],
): void => {
  const state = new Map<string, 0 | 1 | 2>();
  for (const id of [...byId.keys()].sort(compareText)) {
    visitBoneAncestry(id, state, byId, parents, diagnostics);
  }
};

const createBoneLayouts = (
  byId: ReadonlyMap<string, InstantiatedBone>,
  parents: BoneParents,
): ((id: string) => AssetExactFrame | null) => {
  const cache = new Map<string, AssetExactFrame | null>();
  return (start: string): AssetExactFrame | null => {
    let cur = start;
    let layout = cache.get(cur);
    if (layout !== undefined) return layout;
    const path: string[] = [];
    while (layout === undefined) {
      cache.set(cur, null);
      path.push(cur);
      const parent = parents.get(cur);
      if (parent === undefined) return null;
      if (parent === null) {
        layout = identityTypedFrame();
        break;
      }
      cur = parent;
      layout = cache.get(cur);
    }
    while (path.length && layout !== null) {
      const next = path.pop()!;
      layout = composeAssetFrames(
        { ...identityTypedFrame(), origin: layout.origin },
        byId.get(next)!.parentRestFrame,
      );
      cache.set(next, layout);
    }
    return layout;
  };
};

const lowerBoneNodes = (
  byId: ReadonlyMap<string, InstantiatedBone>,
  parents: BoneParents,
  diagnostics: AssetDiagnostic[],
): BoneNode[] => {
  // Canonical runtimes subtract parent pivots to recover the local translation.
  // Accumulate offsets without rotating them here; parent rotation/scale is
  // applied exactly once by the runtime hierarchy, just as in socket frames.
  const layout = createBoneLayouts(byId, parents);
  const lowered: BoneNode[] = [];
  for (const id of [...byId.keys()].sort(compareText)) {
    const bone = byId.get(id)!;
    const canonicalLayout = layout(id);
    if (canonicalLayout === null) {
      addIssue(
        diagnostics,
        boneLocation(bone),
        'asset.invalid-rest-frame',
        `Bone "${id}" has an invalid parent-relative rest frame.`,
      );
      continue;
    }
    const node = lowerBone(bone, parents.get(id) ?? null, canonicalLayout, diagnostics);
    if (node !== null) lowered.push(node);
  }
  return lowered;
};

/** Lower validated instantiated bones into sealed canonical bone nodes. */
export const lowerBones = (
  bones: readonly InstantiatedBone[],
  diagnostics: AssetDiagnostic[],
): BonePlan | null => {
  const index = indexBones(bones, diagnostics);
  const parents = resolveParents(index, diagnostics);
  reportBoneCycles(index.byId, parents, diagnostics);
  if (diagnostics.length > 0) return null;
  const lowered = lowerBoneNodes(index.byId, parents, diagnostics);
  lowered.sort((left, right) => compareText(left.id, right.id));
  const roots = lowered
    .filter((bone) => bone.parentId === null)
    .map((bone) => bone.id)
    .sort(compareText);
  return {
    bones: lowered,
    roots,
    index,
  };
};
