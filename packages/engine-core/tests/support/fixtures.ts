import { loadStdLibsCached } from './stdlibs';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { createRecordScope } from '../../src/project/stdlib/records';
import { resolveFixtures } from '../../src/compiler/world/village/propCatalog';
const spec = 'std/world/dressing/fixtures';
const sources = new Map(
  [
    spec,
    'std/world/flora/plants',
    'std/world/tree/species',
    'std/world/natural/families',
    'std/world/biome/terrain',
  ].map((id) => [virtualLibraryLogicalPath(id), loadStdLibsCached().get(id)!]),
);
export const dressingSource = (path: string) => sources.get(path);
const scope = createRecordScope([...sources.keys()], dressingSource);
const { records } = scope;
export const testFixtures = resolveFixtures(records);
export const testFixtureIds = Object.keys(testFixtures);
export const testFixture = (id: string) => testFixtures[id]!;
