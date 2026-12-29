import type { AnimationClip, ProjectDocument } from '../../model';
import type { FindingSink, IdRegistrar } from '../contract';

export const validateTransformChannels = (
  clip: AnimationClip,
  document: ProjectDocument,
  clipPath: string,
  add: FindingSink,
  registerId: IdRegistrar,
): void => {
  for (const [key, channel] of Object.entries(clip.channels)) {
    const path = `${clipPath}.channels.${key}`;
    registerId(channel.id, path);
    if (key !== channel.id) {
      add({
        code: 'identity.key_mismatch',
        severity: 'error',
        message: `Animation channel key "${key}" does not match ID "${channel.id}".`,
        path,
        clipIds: [clip.id],
      });
    }
    if (!document.scene.nodes[channel.targetNodeId]) {
      add({
        code: 'animation.target_missing',
        severity: 'error',
        message: `Animation channel targets missing node "${channel.targetNodeId}".`,
        path: `${path}.targetNodeId`,
        entityIds: [channel.targetNodeId],
        clipIds: [clip.id],
      });
    }
    if (channel.keys.length === 0) {
      add({
        code: 'animation.invalid_timing',
        severity: 'error',
        message: 'Animation transform channels require at least one keyframe.',
        path: `${path}.keys`,
        clipIds: [clip.id],
      });
    }
    let previousTime = -Infinity;
    for (const [keyIndex, keyframe] of channel.keys.entries()) {
      const keyPath = `${path}.keys[${keyIndex}]`;
      registerId(keyframe.id, keyPath);
      if (keyframe.timeSeconds < 0 || keyframe.timeSeconds > clip.durationSeconds) {
        add({
          code: 'animation.key_out_of_range',
          severity: 'error',
          message: 'Animation key time must be within the clip duration.',
          path: `${keyPath}.timeSeconds`,
          clipIds: [clip.id],
        });
      }
      if (keyframe.timeSeconds <= previousTime) {
        add({
          code: 'animation.key_order',
          severity: 'error',
          message: 'Animation keys must be strictly ordered by time.',
          path: `${keyPath}.timeSeconds`,
          clipIds: [clip.id],
        });
      }
      previousTime = keyframe.timeSeconds;
    }
  }
};
