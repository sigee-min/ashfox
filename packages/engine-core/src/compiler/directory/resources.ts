import { resolveWorkspaceImport } from '../../project/directory/closure';
import { previewCameraAliases, type RawDeclaredPreview } from '../../project/directory/previewDecl';
import type { DirectoryWorkspace } from '../../project/directory/contract';
import { createRecordScope, type RecordRegistry } from '../../project/stdlib/records';
import type { DirectoryWorkspaceCache } from './cache';
import { standardPath } from '../../project/stdlib/defaults';
import type { DirectoryFile } from '../../project/directory/contract';
import { createCameraResolver, type CameraResolver } from '../camera/resolve';

type Files = ReadonlyMap<string, DirectoryFile>;
export const cameraPath = (files: Files) =>
  standardPath((path) => files.get(path)?.source, 'camera');

export interface DirectoryResources {
  readonly cameraFor: (files: Files, records?: RecordRegistry) => CameraResolver;
  readonly cache?: DirectoryWorkspaceCache;
}

/** Share parsed presets within one compile, including independently sealed model slices. */
export const createCameraLookup = (): DirectoryResources['cameraFor'] => {
  const resolvers = new Map<string, CameraResolver>();
  return (files, records) => {
    const file = cameraPath(files);
    const source = files.get(file)?.source;
    if (records?.all('camera_preset').some((row) => row.file !== file))
      return createCameraResolver(source, file, records);
    const key = JSON.stringify([file, source]);
    const cached = resolvers.get(key);
    if (cached) return cached;
    const resolver = createCameraResolver(source, file);
    resolvers.set(key, resolver);
    return resolver;
  };
};

export const previewCamera = (
  { cameraFor, cache }: DirectoryResources,
  { filesByPath, packages }: { filesByPath: Files; packages: DirectoryWorkspace['packages'] },
  file: string,
  unit: {
    previews: readonly RawDeclaredPreview[];
    imports: readonly { path: string; alias: string }[];
  },
) => {
  const aliases = previewCameraAliases(unit.previews);
  if (!aliases.size) return cameraFor(filesByPath);
  const imports = unit.imports.flatMap(({ alias, path }) => {
    if (!aliases.has(alias)) return [];
    const target = resolveWorkspaceImport(packages, file, path, true);
    return target ? [{ alias, path, target }] : [];
  });
  const paths = [cameraPath(filesByPath), ...imports.map((i) => i.target)];
  const scope = createRecordScope(
    paths,
    (path) => filesByPath.get(path)?.source,
    undefined,
    cache?.recordModules,
    { file, imports },
  );
  return cameraFor(filesByPath, scope.records);
};
