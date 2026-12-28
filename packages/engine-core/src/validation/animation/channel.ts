import {
  validateAnimationVector,
  validateKeyedEntries,
  validateKeyframeEasing,
  validateOrderedKeys,
  type ClipValidationContext,
} from './value';

export const validateTransformChannels = (context: ClipValidationContext): void => {
  const { clip, document, add } = context;
  validateKeyedEntries(clip.channels, 'channels', 'Animation channel', context, (channel, path) => {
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
    if (channel.rotationSpace !== undefined && channel.property !== 'rotation') {
      add({
        code: 'animation.invalid_value',
        severity: 'error',
        message: 'rotationSpace is valid only on rotation channels and must be bone or entity.',
        path: `${path}.rotationSpace`,
        clipIds: [clip.id],
      });
    }
    validateOrderedKeys(
      channel.keys,
      path,
      'Animation transform channels require at least one keyframe.',
      'Animation',
      context,
      (kf, keyPath) => {
        validateAnimationVector(kf.value, `${keyPath}.value`, clip.id, add);
        if (kf.preValue) validateAnimationVector(kf.preValue, `${keyPath}.preValue`, clip.id, add);
        if (kf.postValue)
          validateAnimationVector(kf.postValue, `${keyPath}.postValue`, clip.id, add);
        if (kf.easing) validateKeyframeEasing(kf.easing, `${keyPath}.easing`, clip.id, add);
      },
    );
  });
};
