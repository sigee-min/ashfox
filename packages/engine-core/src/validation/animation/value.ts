import type {
  AnimationClip,
  AnimationScalar,
  AnimationVec3,
  KeyframeEasing,
  ProjectDocument,
} from '../../model';
import { isFiniteNumber, isNonEmptyString } from '../shared/value';
import type { FindingSink, IdRegistrar } from '../contract';

export interface ClipValidationContext {
  readonly clip: AnimationClip;
  readonly document: ProjectDocument;
  readonly path: string;
  readonly add: FindingSink;
  readonly registerId: IdRegistrar;
}

export const isValidMolang = (value: {
  readonly kind: unknown;
  readonly source: unknown;
}): boolean => value.kind === 'molang' && isNonEmptyString(value.source);

export const validateKeyedEntries = <T extends { readonly id: string }>(
  entries: Readonly<Record<string, T>>,
  section: 'channels' | 'triggers',
  label: string,
  context: ClipValidationContext,
  validateEntry: (entry: T, entryPath: string) => void,
): void => {
  const { clip, path, add, registerId } = context;
  for (const [key, entry] of Object.entries(entries)) {
    const entryPath = `${path}.${section}.${key}`;
    registerId(entry.id, entryPath);
    if (key !== entry.id) {
      add({
        code: 'identity.key_mismatch',
        severity: 'error',
        message: `${label} key "${key}" does not match ID "${entry.id}".`,
        path: entryPath,
        clipIds: [clip.id],
      });
    }
    validateEntry(entry, entryPath);
  }
};

export const validateOrderedKeys = <
  K extends { readonly id: string; readonly timeSeconds: number },
>(
  keys: readonly K[],
  trackPath: string,
  emptyMessage: string,
  keyLabel: string,
  context: ClipValidationContext,
  validatePayload: (keyframe: K, keyPath: string) => void,
): void => {
  const { clip, add, registerId } = context;
  if (keys.length === 0) {
    add({
      code: 'animation.invalid_timing',
      severity: 'error',
      message: emptyMessage,
      path: `${trackPath}.keys`,
      clipIds: [clip.id],
    });
  }
  let previousTime = -Infinity;
  for (const [keyIndex, keyframe] of keys.entries()) {
    const keyPath = `${trackPath}.keys[${keyIndex}]`;
    registerId(keyframe.id, keyPath);
    validatePayload(keyframe, keyPath);
    if (
      !isFiniteNumber(keyframe.timeSeconds) ||
      keyframe.timeSeconds < 0 ||
      keyframe.timeSeconds > clip.durationSeconds
    ) {
      add({
        code: 'animation.key_out_of_range',
        severity: 'error',
        message: `${keyLabel} key time must be within the clip duration.`,
        path: `${keyPath}.timeSeconds`,
        clipIds: [clip.id],
      });
    }
    if (keyframe.timeSeconds <= previousTime) {
      add({
        code: 'animation.key_order',
        severity: 'error',
        message: `${keyLabel} keys must be strictly ordered by time.`,
        path: `${keyPath}.timeSeconds`,
        clipIds: [clip.id],
      });
    }
    previousTime = keyframe.timeSeconds;
  }
};

export const validateAnimationScalar = (
  value: AnimationScalar,
  path: string,
  clipId: string,
  add: FindingSink,
): void => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      add({
        code: 'animation.invalid_value',
        severity: 'error',
        message: 'Animation numeric values must be finite.',
        path,
        clipIds: [clipId],
      });
    }
    return;
  }
  if (typeof value !== 'object' || value === null || !isValidMolang(value)) {
    add({
      code: 'animation.invalid_value',
      severity: 'error',
      message: 'Animation values must be finite numbers or non-empty Molang expressions.',
      path,
      clipIds: [clipId],
    });
  }
};

export const validateAnimationVector = (
  value: AnimationVec3,
  path: string,
  clipId: string,
  add: FindingSink,
): void => {
  if (!Array.isArray(value) || value.length !== 3) {
    add({
      code: 'animation.invalid_value',
      severity: 'error',
      message: 'Animation transforms require a three-component vector.',
      path,
      clipIds: [clipId],
    });
    return;
  }
  value.forEach((component, index) =>
    validateAnimationScalar(component, `${path}[${index}]`, clipId, add),
  );
};

export const validateKeyframeEasing = (
  easing: KeyframeEasing,
  path: string,
  clipId: string,
  add: FindingSink,
): void => {
  if (!isNonEmptyString(easing.type)) {
    add({
      code: 'animation.invalid_value',
      severity: 'error',
      message: 'Animation easing types must be non-empty.',
      path: `${path}.type`,
      clipIds: [clipId],
    });
  }
  easing.arguments?.forEach((argument, index) =>
    validateAnimationScalar(argument, `${path}.arguments[${index}]`, clipId, add),
  );
};
