import type { DirectoryWorkspaceCache } from './cache';
import { standardPath } from '../../project/stdlib/defaults';
import type { DirectoryFile } from '../../project/directory/contract';
import { createCameraResolver, type CameraResolver } from '../camera/resolve';

type Files = ReadonlyMap<string, DirectoryFile>;
export const cameraPath = (files: Files) =>
  standardPath((path) => files.get(path)?.source, 'camera');

export interface DirectoryResources {
  readonly cameraFor: (files: Files) => CameraResolver;
  readonly cache?: DirectoryWorkspaceCache;
}

/** Share parsed presets within one compile, including independently sealed model slices. */
export const createCameraLookup = (): DirectoryResources['cameraFor'] => {
  const resolvers = new Map<string, CameraResolver>();
  return (files) => {
    const file = cameraPath(files);
    const source = files.get(file)?.source;
    const key = JSON.stringify([file, source]);
    const cached = resolvers.get(key);
    if (cached) return cached;
    const resolver = createCameraResolver(source, file);
    resolvers.set(key, resolver);
    return resolver;
  };
};
