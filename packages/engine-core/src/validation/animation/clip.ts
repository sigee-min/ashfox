import type { AnimationClip, ProjectDocument } from '../../model';
import { isNonEmptyString } from '../shared/value';
import type { FindingSink, IdRegistrar } from '../contract';
import { isValidMolang, validateAnimationScalar, type ClipValidationContext } from './value';
import { validateTransformChannels } from './channel';
import { validateTriggerTracks } from './trigger';

export const validateAnimationClip = (
  clip: AnimationClip,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
  registerId: IdRegistrar,
): void => {
  const context: ClipValidationContext = { clip, document, path, add, registerId };
  if (!isNonEmptyString(clip.name)) {
    add({
      code: 'document.required_value',
      severity: 'error',
      message: 'Animation names must be non-empty.',
      path: `${path}.name`,
      clipIds: [clip.id],
    });
  }
  if (clip.durationSeconds <= 0) {
    add({
      code: 'animation.invalid_timing',
      severity: 'error',
      message: 'Animation duration must be greater than zero.',
      path: `${path}.durationSeconds`,
      clipIds: [clip.id],
    });
  }
  if (clip.fps <= 0) {
    add({
      code: 'animation.invalid_timing',
      severity: 'error',
      message: 'Animation FPS must be greater than zero.',
      path: `${path}.fps`,
      clipIds: [clip.id],
    });
  }
  for (const [field, expr] of [
    ['startDelay', clip.startDelay],
    ['loopDelay', clip.loopDelay],
    ['animationTimeUpdate', clip.animationTimeUpdate],
  ] as const) {
    if (expr && !isValidMolang(expr)) {
      add({
        code: 'animation.invalid_value',
        severity: 'error',
        message: `${field} requires a non-empty Molang expression.`,
        path: `${path}.${field}.source`,
        clipIds: [clip.id],
      });
    }
  }
  if (clip.blendWeight !== undefined)
    validateAnimationScalar(clip.blendWeight, `${path}.blendWeight`, clip.id, add);
  validateTransformChannels(context);
  validateTriggerTracks(context);
};
