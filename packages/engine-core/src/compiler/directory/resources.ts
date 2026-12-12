import type { DirectoryWorkspaceCache } from './cache';
import { CAMERA_STD_MODULE, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { createCameraResolver, type CameraResolver } from '../camera/resolve';

export const CAMERA_PATH = virtualLibraryLogicalPath(CAMERA_STD_MODULE);

export interface DirectoryResources {
  readonly cameraFor: (source: string | undefined) => CameraResolver;
  readonly cache?: DirectoryWorkspaceCache;
}

/** Share parsed presets within one compile, including independently sealed model slices. */
export const createCameraLookup = (): DirectoryResources['cameraFor'] => {
  const resolvers = new Map<string | undefined, CameraResolver>();
  return (source) => {
    const cached = resolvers.get(source);
    if (cached) return cached;
    const resolver = createCameraResolver(source);
    resolvers.set(source, resolver);
    return resolver;
  };
};
