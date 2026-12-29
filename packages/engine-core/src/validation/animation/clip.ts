import type { AnimationClip, ProjectDocument } from '../../model';
import { isNonEmptyString } from '../shared/value';
import type { FindingSink, IdRegistrar } from '../contract';
import { validateTransformChannels } from './channel';

export const validateAnimationClip = (
  clip: AnimationClip,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
  registerId: IdRegistrar,
): void => {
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
  validateTransformChannels(clip, document, path, add, registerId);
};
