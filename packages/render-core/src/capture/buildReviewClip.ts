import {
  analyzeAnimationPreview,
  isRestPurpose,
  type AnimationClip,
  type ProjectDocument,
} from '@ashfox/engine-core';

export const resolveBuildReviewClip = (document: ProjectDocument): AnimationClip | null => {
  const rest = Object.values(document.animations).filter((clip) => isRestPurpose(clip.purpose));
  const preferred =
    rest.length === 1 ? rest[0] : rest.find((clip) => clip.actions?.includes('idle'));
  if (
    !preferred ||
    Object.keys(preferred.channels).length === 0 ||
    analyzeAnimationPreview(preferred).length > 0
  ) {
    return null;
  }
  return preferred;
};
