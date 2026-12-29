import { createPresetLookResolver } from '../../src/compiler/look/resolve';
import { resolveArtDirection } from '../../src/compiler/surface/palette';
import { resolveStructureCatalog } from '../../src/compiler/structure/tiles';
import { createRecordScope } from '../../src/project/stdlib/records';
import { libraryPackages } from '../../src/project/workspace/graph/libraries';
import { providers } from '../../src/project/stdlib/providers';
import { loadStdLibsCached } from './stdlibs';
import { resolveAmbientEffects } from '../../src/compiler/world/ambientEffects';
import { resolveWorldWaterModule } from '../../src/compiler/world/waterLibrary';
import {
  extractSourceImports,
  isVirtualLibrarySpecifier,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../src/project/stdlib/resolve';

const standard = loadStdLibsCached();
const packages = libraryPackages(
  { libraries: [{ name: 'std' }], packages: [] },
  [...standard.keys()].map(virtualLibraryLogicalPath),
);

/** Reads `packages/library/std/**` from the repository; `extra` workspace sources win. */
export const repoSource = (extra?: ReadonlyMap<string, string>) =>
  Object.assign(
    (logicalPath: string): string | undefined => {
      const own = extra?.get(logicalPath);
      if (own !== undefined) return own;
      const spec = virtualLibrarySpecifierFromPath(logicalPath);
      return spec ? standard.get(spec) : undefined;
    },
    { packages },
  );

const buildStdLookLibrary = (): ReadonlyMap<string, string> => {
  const map = new Map<string, string>();
  const queue = Object.values(providers[0].manifest.defaults).map(
    (subpath) => 'std' + subpath.slice(1),
  );
  while (queue.length > 0) {
    const spec = queue.pop()!;
    if (map.has(spec)) continue;
    const src = standard.get(spec)!;
    map.set(spec, src);
    for (const imp of extractSourceImports(src)) {
      if (isVirtualLibrarySpecifier(imp) && !map.has(imp)) queue.push(imp);
    }
  }
  return map;
};

/** The implicit world std modules (and their transitive `std/*` imports) as a virtual library. */
export const STD_LOOK_LIBRARY: ReadonlyMap<string, string> = buildStdLookLibrary();

// Only unmodified standard fixtures share parsed records. Overrides need their own module scope.
const scope = createRecordScope(
  [...STD_LOOK_LIBRARY.keys()].map(virtualLibraryLogicalPath),
  repoSource(),
);

/** Resolves the repository std ambient presets and weather rules. */
export const testWorldAmbient = (entryPath: string, extra?: ReadonlyMap<string, string>) =>
  resolveAmbientEffects(entryPath, repoSource(extra), extra ? undefined : scope).ambient;

/** Resolves the repository std water presets and derivation rules. */
export const testWorldWater = (
  entryPath: string,
  extra?: ReadonlyMap<string, string>,
): ReturnType<typeof resolveWorldWaterModule>['water'] =>
  resolveWorldWaterModule(entryPath, repoSource(extra), extra ? undefined : scope).water;

export const testArtDirection = resolveArtDirection(scope.records).artDirection;
export const testStructureCatalog = resolveStructureCatalog(scope.records);
export const testSurfaceCatalog = {
  id: 'test',
  surfaces: testStructureCatalog.surfaces,
  trim: testStructureCatalog.trim,
};

export const presetLook = createPresetLookResolver('preview.ashfox', repoSource());
