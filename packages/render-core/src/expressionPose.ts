import * as THREE from 'three';

const EXPRESSION_VARIANT_TAG = 'expression-variant';
const EXPRESSION_KEY_PREFIX = 'expression:';
const GROUP_MARKERS = new Set([
  'variant_group',
  'expression',
  'expression_slot',
  'expression-variant',
]);
const UNDERSCORE_VARIANT_RE =
  /(?:^|_)(?:variant_group|expression)_([a-z0-9-]+?)(?:_(?:left|right))?$/iu;

/** Resolved glTF expression-variant target tracked for canonical clip-switch reset. */
export interface GltfExpressionVariantTarget {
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

const rawObjectName = (object: THREE.Object3D, userData: AshfoxNodeUserData): string => {
  if (typeof userData.ashfoxId === 'string' && userData.ashfoxId.length > 0) {
    return userData.ashfoxId;
  }
  if (typeof userData.name === 'string' && userData.name.length > 0) {
    return userData.name;
  }
  return object.name || '';
};

const variantFromPathSegments = (rawName: string): string | null => {
  const segments = rawName.split(/[/:|]+/).filter(Boolean);
  let markerIdx = -1;
  for (let i = 0; i < segments.length; i += 1) {
    if (GROUP_MARKERS.has(segments[i]!.toLowerCase())) markerIdx = i;
  }
  if (markerIdx < 0 || markerIdx >= segments.length - 1) return null;
  const last = segments[segments.length - 1]!;
  const hasSideSuffix = (last === 'left' || last === 'right') && segments.length - 2 > markerIdx;
  return (hasSideSuffix ? segments[segments.length - 2]! : last).toLowerCase();
};

const variantFromTagOrName = (tags: readonly unknown[], rawName: string): string | null => {
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.startsWith(EXPRESSION_KEY_PREFIX)) {
      return tag.slice(EXPRESSION_KEY_PREFIX.length).toLowerCase();
    }
  }
  const segments = rawName.split(/[/:|]+/).filter(Boolean);
  const last = segments[segments.length - 1];
  if (!last) return null;
  const hasSideSuffix = (last === 'left' || last === 'right') && segments.length >= 2;
  return (hasSideSuffix ? segments[segments.length - 2]! : last).toLowerCase();
};

/** Identify whether a Three.js glTF object represents an `expression-variant` node. */
export const resolveGltfExpressionVariant = (
  object: THREE.Object3D,
): { readonly isNeutral: boolean } | null => {
  const userData = (object.userData ?? {}) as AshfoxNodeUserData;
  const rawName = rawObjectName(object, userData);
  if (Array.isArray(userData.ashfoxTags) && userData.ashfoxTags.includes(EXPRESSION_VARIANT_TAG)) {
    const variant = variantFromTagOrName(userData.ashfoxTags, rawName);
    return { isNeutral: variant === 'neutral' };
  }
  if (!rawName) return null;
  const pathVariant = variantFromPathSegments(rawName);
  if (pathVariant !== null) {
    return { isNeutral: pathVariant === 'neutral' };
  }
  const match = UNDERSCORE_VARIANT_RE.exec(rawName);
  if (match?.[1]) {
    return { isNeutral: match[1].toLowerCase() === 'neutral' };
  }
  return null;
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

const isObject3D = (
  value: THREE.Object3D | readonly GltfExpressionVariantTarget[],
): value is THREE.Object3D => 'traverse' in value;

/** Reset every `expression-variant` node to rest scale (`neutral=[1,1,1]`, others=`[0,0,0]`). */
export const resetGltfExpressionVariants = (
  target: THREE.Object3D | readonly GltfExpressionVariantTarget[],
): number => {
  const entries = isObject3D(target) ? collectGltfExpressionVariants(target) : target;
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
