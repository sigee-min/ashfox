/** The camera presets a directory compile reads, and the previews that name their own. */
import type { DirectoryWorkspace } from '../../project/directory/contract';
import { previewCameraAliases, type RawDeclaredPreview } from '../../project/directory/previewDecl';
import { standardPath } from '../../project/stdlib/defaults';
import { createRecordScope, type RecordRegistry } from '../../project/stdlib/records';
import { createCameraResolver, type CameraResolver } from '../camera/views';
import { resolveCachedImport, type FilesByPath, type StructureCache } from './units';

export interface ModelResources {
  readonly cameraFor: (files: FilesByPath, records?: RecordRegistry) => CameraResolver;
  readonly cache?: Pick<StructureCache, 'recordModules' | 'assetUnits'>;
  readonly virtualLibraries?: ReadonlyMap<string, string>;
}

export const cameraPath = (files: FilesByPath) =>
  standardPath((path) => files.get(path)?.source, 'camera');

export const createCameraLookup = (): ModelResources['cameraFor'] => {
  const resolvers = new Map<string, CameraResolver>();
  return (files, records) => {
    const file = cameraPath(files);
    const source = files.get(file)?.source;
    if (records?.all('camera_preset').some((row) => row.file !== file)) {
      return createCameraResolver(source, file, records);
    }
    const key = JSON.stringify([file, source]);
    let resolver = resolvers.get(key);
    if (!resolver) {
      resolver = createCameraResolver(source, file);
      resolvers.set(key, resolver);
    }
    return resolver;
  };
};

export const previewCamera = (
  { cameraFor, cache }: ModelResources,
  { filesByPath, packages }: { filesByPath: FilesByPath; packages: DirectoryWorkspace['packages'] },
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
    const target = resolveCachedImport(packages, file, path, true);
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
