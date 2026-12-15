import { buildAssetProfile, FootprintBudget } from '../../src/compiler/assets/assetProfile';
import { measureModelParts } from '../../src/model/collider';
import type { CompiledModel } from '../../src/model/compiled';
import { DEFAULT_TRAITS, type AssetTraits } from '../../src/project/program/syntax/schemas';
export const fixtureProfile = (
  file: string,
  model: CompiledModel,
  mount: AssetTraits['mount'] = 'ground',
) =>
  buildAssetProfile(
    file,
    { ...DEFAULT_TRAITS, mount },
    { kind: 'model', parts: measureModelParts(model.scene), file, budget: new FootprintBudget() },
    undefined,
  );
import { resolveCivilProfiles } from '../../src/compiler/world/civilProfiles';
import { resolveStampKits } from '../../src/compiler/world/stampKits';
import { resolveStructureCatalog } from '../../src/compiler/structure/tiles/catalog';
import { createRecordScope } from '../../src/project/stdlib/records';
import { STD_INDEX } from './defaults';
import { testCameraResolver } from './camera';
import { testPropModels } from './propbundle';
import { loadStdLibsCached } from './stdlibs';
import { createLookDesignReader } from '../../src/compiler/look/design';
import type { ResolvedLook } from '../../../../packages/library/sdk/spec/look';
import { compileWorld, type WorldProduct } from '../../src/compiler/world';
import {
  resolveWorldAmbience,
  type ResolvedWorldAmbience,
} from '../../src/compiler/world/ambienceDesign';
import {
  resolveWorldAmbient,
  type ResolvedWorldAmbient,
} from '../../src/compiler/world/ambientDesign';
import { resolveLook, createPresetLookResolver } from '../../src/compiler/look/resolve';
import {
  resolveWorldWaterModule,
  type ResolvedWorldWaterLibrary,
} from '../../src/compiler/world/waterLook';
import type { WorldCompileInputs } from '../../src/compiler/world/compileCatalogs';
import {
  extractSourceImports,
  isVirtualLibrarySpecifier,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../src/project/stdlib/resolve';
import type { WorldSourceUnit } from '../../src/project/world/contract';

const standard = loadStdLibsCached();

/** Reads `packages/library/std/**` from the repository; `extra` workspace sources win. */
const repoSource =
  (extra?: ReadonlyMap<string, string>) =>
  (logicalPath: string): string | undefined => {
    const own = extra?.get(logicalPath);
    if (own !== undefined) return own;
    const spec = virtualLibrarySpecifierFromPath(logicalPath);
    return spec ? standard.get(spec) : undefined;
  };

const buildStdLookLibrary = (): ReadonlyMap<string, string> => {
  const map = new Map<string, string>();
  const queue = [STD_INDEX];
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

const standardLooks = createLookDesignReader();
const cameraResolver = testCameraResolver();

/** Resolves a test world's look against the repository std look presets (plus `extra` modules). */
export const testWorldLook = (
  unit: WorldSourceUnit,
  entryPath = `${unit.id}.ashfox`,
  extra?: ReadonlyMap<string, string>,
): ResolvedLook =>
  resolveLook(unit.look, entryPath, repoSource(extra), extra ? undefined : standardLooks).look;

/** Resolves the repository std ambient presets and rules for test worlds. */
export const testWorldAmbient = (
  entryPath: string,
  extra?: ReadonlyMap<string, string>,
): ResolvedWorldAmbient =>
  resolveWorldAmbient(entryPath, repoSource(extra), extra ? undefined : scope).ambient;

/** Resolves the repository std water presets and derivation rules for test worlds. */
export const testWorldWater = (
  entryPath: string,
  extra?: ReadonlyMap<string, string>,
): ResolvedWorldWaterLibrary =>
  resolveWorldWaterModule(entryPath, repoSource(extra), extra ? undefined : scope).water;

/** Resolves the repository std ambience presets and rules for test worlds. */
export const testWorldAmbience = (
  entryPath: string,
  extra?: ReadonlyMap<string, string>,
): ResolvedWorldAmbience =>
  resolveWorldAmbience(entryPath, repoSource(extra), extra ? undefined : scope).ambience;

export const testWorldContext = (unit: WorldSourceUnit, file: string) => ({
  file,
  look: testWorldLook(unit, file),
  cameraResolver,
  resolvePreset: createPresetLookResolver(file, repoSource()),
});

import { resolveGrowth } from '../../src/compiler/world/growth';
// Only unmodified standard fixtures share parsed records. Overrides need their own module scope.
const scope = createRecordScope(
  [...STD_LOOK_LIBRARY.keys()].map(virtualLibraryLogicalPath),
  repoSource(),
);
const { records } = scope;
const testGrowth = resolveGrowth(scope);
export const testBridgeProfiles = resolveCivilProfiles(records);
export const testBiomes = testBridgeProfiles.biomes.map((b) => b.id);
export const testClimates = testBridgeProfiles.labels;
export const testStructureCatalog = {
  ...resolveStructureCatalog(records),
  growth: testGrowth,
  biomeIds: new Set(testBiomes),
};
import { compileSubterraneanCaves } from '../../src/compiler/world/subterranean';
export const compileTestCaves = compileSubterraneanCaves.bind(null, testBridgeProfiles.cave);
export const testThemes = Object.freeze({
  rural: testBridgeProfiles.themes.get('VillageTheme'),
  medieval_town: testBridgeProfiles.themes.get('TownTheme'),
  castle_citadel: testBridgeProfiles.themes.get('CitadelTheme'),
  modern_urban: testBridgeProfiles.themes.get('CityTheme'),
});
export const testStampKits = resolveStampKits(records);

export const testSurfaces = testStructureCatalog.surfaces;
export const testSurfaceCatalog = {
  id: 'test',
  surfaces: testSurfaces,
  trim: testStructureCatalog.trim,
};
/** Compiles a parsed test world with the std environment modules and fixture prop catalog. */
export const compileWithStdLook = (
  unit: WorldSourceUnit,
  inputs: Omit<
    WorldCompileInputs,
    | 'resolvePreset'
    | 'look'
    | 'ambient'
    | 'ambience'
    | 'cameraResolver'
    | 'water'
    | 'surfaces'
    | 'civilProfiles'
    | 'stampKits'
  > = {
    structures: new Map(),
    file: `${unit.id}.ashfox`,
  },
  ambient = testWorldAmbient(inputs.file),
  civilProfiles = testBridgeProfiles,
  surfaces = testSurfaces,
): WorldProduct =>
  compileWorld(unit, {
    ...inputs,
    civilProfiles,
    stampKits: testStampKits,
    surfaces,
    models: inputs.models ?? testPropModels(),
    ...testWorldContext(unit, inputs.file),
    ambient,
    water: testWorldWater(inputs.file),
    ambience: testWorldAmbience(inputs.file),
  });

export const expressionFields = (fields: string) =>
  fields.replace(/(\w+) = ([^;]+);/gu, (_, key: string, value: string) => {
    if (key === 'implicit') return key + ': bool = ' + value + ';';
    if (key === 'anchor_stage') return key + ': string = "' + value + '";';
    const type =
      key === 'cloud_altitude'
        ? 'integer'
        : value.startsWith('#')
          ? 'color'
          : value.endsWith('deg')
            ? 'degree'
            : 'ratio';
    return key + ': ' + type + ' = ' + value + ';';
  });

// Reproduce the SDK defaults from parsed standard records without a second content reader.
export const sdkEnvironment = () => {
  const { presets, weather } = testWorldAmbient('environment.ashfox');
  const effects = Object.fromEntries(
    Object.entries(presets).map(([id, { motion, weather, requiresRadius }]) => [
      id,
      { motion, weather, requiresRadius },
    ]),
  );
  const profiles = Object.fromEntries(
    Array.from(weather, ([id, { profile, impact, wetness, cloud }]) => [
      id,
      { ...profile, impact, wetness, cloud },
    ]),
  );
  return { effects, profiles };
};
