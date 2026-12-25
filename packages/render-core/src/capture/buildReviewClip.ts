import {
  analyzeAnimationPreview,
  isRestPurpose,
  type AnimationClip,
  type ProjectDocument,
} from '@ashfox/engine-core';

export const resolveBuildReviewClip = (document: ProjectDocument): AnimationClip | null => {
  const preferred = Object.values(document.animations).find((clip) => isRestPurpose(clip.purpose));
  if (
    !preferred ||
    Object.keys(preferred.channels).length === 0 ||
    analyzeAnimationPreview(preferred).length > 0
  ) {
    return null;
  }
  return preferred;
};
