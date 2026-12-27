/** The camera presets a directory compile reads, and the previews that name their own. */
import type { DirectoryWorkspace } from '../../project/directory/contract';
import { previewCameraAliases, type RawDeclaredPreview } from '../../project/directory/previewDecl';
import { optionalDefault, capabilityPath } from '../../project/stdlib/defaults';
import { createRecordScope, type RecordRegistry } from '../../project/stdlib/records';
import { createCameraResolver, type CameraResolver } from '../camera/views';
import { resolveCachedImport, type FilesByPath, type StructureCache } from './units';

export interface ModelResources {
  readonly cameraFor: (
    files: FilesByPath,
    requester: string,
    records?: RecordRegistry,
  ) => CameraResolver;
  readonly cache?: Pick<StructureCache, 'recordModules' | 'assetUnits'>;
}

export const cameraPath = (files: FilesByPath, requester: string) =>
  optionalDefault(files.packages ?? [], 'camera', requester);

export const createCameraLookup = (): ModelResources['cameraFor'] => {
  const resolvers = new Map<string, CameraResolver>();
  return (files, requester, records) => {
    const file = cameraPath(files, requester);
    if (!file)
      return createCameraResolver(undefined, requester, records, () =>
        capabilityPath(files, 'camera', requester),
      );
    const source = files.get(file)?.source;
    if (records) {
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
  if (!aliases.size) return cameraFor(filesByPath, file);
  const imports = unit.imports.flatMap(({ alias, path }) => {
    if (!aliases.has(alias)) return [];
    const target = resolveCachedImport(packages, file, path);
    return target ? [{ alias, path, target }] : [];
  });
  const camera = cameraPath(filesByPath, file);
  const paths = [...(camera ? [camera] : []), ...imports.map((i) => i.target)];
  const scope = createRecordScope(
    paths,
    (path) => filesByPath.get(path)?.source,
    undefined,
    cache?.recordModules,
    new Map([[file, { imports }]]),
  );
  return cameraFor(filesByPath, file, scope.records);
};
