import { kitReferences, resolveDressingKits } from '../../src/compiler/world/dressing/kits';
import { loadStdLibsCached } from './stdlibs';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { createRecordScope } from '../../src/project/stdlib/records';
import { resolveFixtures } from '../../src/compiler/world/village/propCatalog';
const spec = 'std/world/dressing/fixtures';
export const fixturePath = virtualLibraryLogicalPath(spec);
export const fixtureSource = loadStdLibsCached().get(spec)!;
const kitSpec = 'std/world/dressing/kits';
import { resolveGrowth } from '../../src/compiler/world/growth';
const sources = new Map(
  [
    spec,
    kitSpec,
    'std/world/dressing/boulevard',
    'std/world/flora/plants',
    'std/world/tree/species',
    'std/world/natural/families',
    'std/world/biome/terrain',
  ].map((id) => [virtualLibraryLogicalPath(id), loadStdLibsCached().get(id)!]),
);
export const dressingSource = (path: string) => sources.get(path);
const scope = createRecordScope([...sources.keys()], dressingSource);
const { records } = scope;
export const testGrowth = resolveGrowth(scope);
export const testFixtures = resolveFixtures(records);
export const testKits = resolveDressingKits(records, testFixtures, testGrowth);
export const testDressingIds = kitReferences(testKits).fixtures;
export const testFixtureIds = Object.keys(testFixtures);
export const testFixture = (id: string) => testFixtures[id]!;

export const speciesProfiles = testGrowth.species,
  familyProfiles = testGrowth.families;
export const speciesIds = Object.keys(speciesProfiles),
  familyIds = Object.keys(familyProfiles);
