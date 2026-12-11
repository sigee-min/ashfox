import type { WorldObservationPayload } from '@ashfox/render-core/observation/contract';
import { WorldObservationRenderer } from '../../../../../packages/render-core/src/worldRender';
import { auditWorldAtlas } from './worldatlasaudit';

export { ObservationStage } from '../../../../../packages/render-core/src/worldLook';
export { auditLifeShadow } from './worldlifeshadow';

let renderer: WorldObservationRenderer | undefined;

/** Browser capture harness wrapping the canonical WorldObservationRenderer seam. */
export const renderWorldObservation = async (
  payload: WorldObservationPayload,
  width: number,
  height: number,
  withoutLife = false,
  atlasAudit = false,
): Promise<{ readonly mime: 'image/png'; readonly data: string }> => {
  renderer ??= new WorldObservationRenderer(width, height);
  if (!withoutLife && !atlasAudit) return renderer.capture(payload, width, height);
  return renderer.capture(payload, width, height, {
    onPrepared: ({ worldRoot, lifeGroup }) => {
      if (withoutLife) lifeGroup.visible = false;
      if (atlasAudit) auditWorldAtlas(worldRoot);
    },
  });
};
