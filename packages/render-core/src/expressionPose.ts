import * as THREE from 'three';

const EXPRESSION_VARIANT_TAG = 'expression-variant';

/** Resolved glTF expression-variant target tracked for canonical clip-switch reset. */
interface GltfExpressionVariantTarget {
  readonly object: THREE.Object3D;
  readonly isNeutral: boolean;
  readonly restScale: readonly [number, number, number];
  readonly matchNames: readonly string[];
}

interface AshfoxNodeUserData {
  readonly ashfoxTags?: unknown;
  readonly ashfoxId?: unknown;
  readonly name?: unknown;
}

/** Identify whether a Three.js glTF object represents an `expression-variant` node via `ashfoxTags`. */
export const resolveGltfExpressionVariant = (
  object: THREE.Object3D,
): { readonly isNeutral: boolean } | null => {
  const userData = (object.userData ?? {}) as AshfoxNodeUserData;
  if (
    !Array.isArray(userData.ashfoxTags) ||
    !userData.ashfoxTags.includes(EXPRESSION_VARIANT_TAG)
  ) {
    return null;
  }
  // Read the exported rest pose once, before any mixer action starts.
  return { isNeutral: object.scale.x === 1 };
};

const collectMatchNames = (object: THREE.Object3D, userData: AshfoxNodeUserData): string[] => {
  const names = new Set<string>();
  if (object.name) names.add(object.name);
  if (object.uuid) names.add(object.uuid);
  if (typeof userData.name === 'string' && userData.name) {
    names.add(userData.name);
    names.add(THREE.PropertyBinding.sanitizeNodeName(userData.name));
  }
  if (typeof userData.ashfoxId === 'string' && userData.ashfoxId) {
    names.add(userData.ashfoxId);
    names.add(THREE.PropertyBinding.sanitizeNodeName(userData.ashfoxId));
  }
  return [...names];
};

/** Collect all `expression-variant` targets under a glTF/Three scene root. */
export const collectGltfExpressionVariants = (
  root: THREE.Object3D,
): readonly GltfExpressionVariantTarget[] => {
  const targets: GltfExpressionVariantTarget[] = [];
  root.traverse((object) => {
    const resolved = resolveGltfExpressionVariant(object);
    if (!resolved) return;
    const userData = (object.userData ?? {}) as AshfoxNodeUserData;
    const restScale: readonly [number, number, number] = resolved.isNeutral ? [1, 1, 1] : [0, 0, 0];
    targets.push({
      object,
      isNeutral: resolved.isNeutral,
      restScale,
      matchNames: collectMatchNames(object, userData),
    });
  });
  return targets;
};

/** Collect sanitized node names whose `.scale` property is animated by `clip`. */
export const clipAnimatedScaleNodeNames = (clip: THREE.AnimationClip): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const track of clip.tracks) {
    const parsed = THREE.PropertyBinding.parseTrackName(track.name);
    if (parsed.propertyName === 'scale' && typeof parsed.nodeName === 'string' && parsed.nodeName) {
      names.add(parsed.nodeName);
    }
  }
  return names;
};

export const resetGltfExpressionVariants = (
  entries: readonly GltfExpressionVariantTarget[],
): number => {
  for (const entry of entries) {
    entry.object.scale.set(entry.restScale[0], entry.restScale[1], entry.restScale[2]);
  }
  return entries.length;
};

/** Restore rest scale for `expression-variant` nodes not animated by the active clip. */
export const resetUnanimatedExpressionVariants = (
  targets: readonly GltfExpressionVariantTarget[],
  animatedScaleNames: ReadonlySet<string>,
): number => {
  let resetCount = 0;
  for (const entry of targets) {
    const isAnimated = entry.matchNames.some((name) => animatedScaleNames.has(name));
    if (isAnimated) continue;
    entry.object.scale.set(entry.restScale[0], entry.restScale[1], entry.restScale[2]);
    resetCount += 1;
  }
  return resetCount;
};
