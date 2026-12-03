import type { ProjectDocument } from '@ashfox/engine-core';

import { projectToThreeScene } from '../projection';
import type { ProjectSceneProjection } from '../sceneTypes';

export interface CaptureProjectionOptions {
  showTextures?: boolean;
}

export const createCaptureProjection = (
  document: ProjectDocument,
  options: CaptureProjectionOptions = {},
): ProjectSceneProjection =>
  projectToThreeScene(document, {
    showSkeleton: false,
    showTextures: options.showTextures,
    showWireframe: false,
    untexturedColor: '#b59a74',
  });
