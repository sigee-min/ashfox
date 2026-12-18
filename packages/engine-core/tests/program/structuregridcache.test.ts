import assert from 'node:assert/strict';
import {
  collectStructureGraph,
  resolveStructureImportPath,
} from '../../src/compiler/directory/models';
import { createDirectoryWorkspaceCache } from '../../src/compiler/directory/workspace';
import { evaluateStructure } from '../../src/compiler/structure/compile';
import type { EvaluatedStructureResult } from '../../src/compiler/structure/contract';
import { StructureInputError } from '../../src/project/structure/contract';
import { testStructureCatalog } from '../support/look';

const countState = (result: EvaluatedStructureResult, stateIdx: number): number => {
  let count = 0;
  for (let i = 0; i < result.grid.voxels.length; i += 1) {
    if (result.grid.voxels[i] === stateIdx) count += 1;
  }
  return count;
};

const captureError = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('Expected call to throw');
};

const rootStructureSource = (upperX: number, block = 'cobblestone'): string => `ashfox 1
structure dim_st {
  density = 1; seed = 1; size = (5b, 7b, 5b);
  palette { wall = ${block}; }
  box { from = (0b, 0b, 0b); to = (${upperX}b, 3b, 4b); block = wall; }
}
`;

const evalWithCache = (
  entry: string,
  readSource: (path: string) => string | undefined,
  cache: ReturnType<typeof createDirectoryWorkspaceCache>,
): EvaluatedStructureResult => {
  const graph = collectStructureGraph(entry, readSource, [], { cache });
  return evaluateStructure(
    testStructureCatalog,
    entry,
    graph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
};

const evalReusedAndFresh = (
  entry: string,
  readSource: (path: string) => string | undefined,
  cache: ReturnType<typeof createDirectoryWorkspaceCache>,
) => ({
  reused: evalWithCache(entry, readSource, cache),
  fresh: evalWithCache(entry, readSource, createDirectoryWorkspaceCache()),
});

const assertInvalidMatchesFresh = (
  entry: string,
  readSource: (path: string) => string | undefined,
  cache: ReturnType<typeof createDirectoryWorkspaceCache>,
): void => {
  const invalidReusedErr = captureError(() => evalWithCache(entry, readSource, cache));
  const invalidFreshErr = captureError(() =>
    evalWithCache(entry, readSource, createDirectoryWorkspaceCache()),
  );
  assert.ok(invalidReusedErr instanceof StructureInputError);
  assert.ok(invalidFreshErr instanceof StructureInputError);
  assert.equal(invalidReusedErr.detail.code, invalidFreshErr.detail.code);
  assert.equal(invalidReusedErr.detail.file, invalidFreshErr.detail.file);
  assert.equal(invalidReusedErr.message, invalidFreshErr.message);
};

// 1. Root edit at the same path (issue #2743 reproduction: 40 -> 80 voxels, 175 cells).
{
  const files = new Map<string, string>([['a.ashfox', rootStructureSource(1)]]);
  const readSource = (path: string) => files.get(path);
  const cache = createDirectoryWorkspaceCache();

  const initial = evalWithCache('a.ashfox', readSource, cache);
  assert.equal(initial.grid.voxels.length, 175);
  assert.equal(countState(initial, 1), 40);

  // Unchanged-input reuse returns the same frozen evaluation result.
  assert.strictEqual(evalWithCache('a.ashfox', readSource, cache), initial);

  // Change upper x from 1b to 3b at the same root path.
  files.set('a.ashfox', rootStructureSource(3));
  const { reused: reusedAfterEdit, fresh: freshAfterEdit } = evalReusedAndFresh(
    'a.ashfox',
    readSource,
    cache,
  );
  assert.equal(reusedAfterEdit.grid.voxels.length, 175);
  assert.equal(freshAfterEdit.grid.voxels.length, 175);
  assert.equal(countState(reusedAfterEdit, 1), 80);
  assert.equal(countState(freshAfterEdit, 1), 80);
  assert.deepEqual([...reusedAfterEdit.grid.voxels], [...freshAfterEdit.grid.voxels]);
  assert.deepEqual(reusedAfterEdit.grid.states, freshAfterEdit.grid.states);

  // Invalid root edit surfaces the same diagnostic as fresh evaluation.
  files.set('a.ashfox', rootStructureSource(3, 'nonexistent_block'));
  assertInvalidMatchesFresh('a.ashfox', readSource, cache);
}

// 2. Imported prefab edit at the same path + invalid prefab edit.
{
  const hostSource = `ashfox 1
structure prefab_host {
  import "./pillar.ashfox" as p;
  density = 1; seed = 1; size = (5b, 6b, 5b);
  place p.Pillar { at = (1b, 0b, 1b); rotate = 0; }
}
`;
  const prefabSource = (topY: number, block = 'cobblestone'): string => `ashfox 1
module pillar {
  palette { stone = ${block}; }
  export prefab Pillar {
    box { from = (0b, 0b, 0b); to = (0b, ${topY}b, 0b); block = stone; }
  }
}
`;

  const files = new Map<string, string>([
    ['prefab_host.ashfox', hostSource],
    ['pillar.ashfox', prefabSource(1)],
  ]);
  const readSource = (path: string) => files.get(path);
  const cache = createDirectoryWorkspaceCache();

  const initial = evalWithCache('prefab_host.ashfox', readSource, cache);
  assert.equal(countState(initial, 1), 2);

  // Unchanged prefab + host reuses the cached grid.
  assert.strictEqual(evalWithCache('prefab_host.ashfox', readSource, cache), initial);

  // Edit imported prefab at the same path.
  files.set('pillar.ashfox', prefabSource(4));
  const { reused: reusedAfterEdit, fresh: freshAfterEdit } = evalReusedAndFresh(
    'prefab_host.ashfox',
    readSource,
    cache,
  );
  assert.equal(countState(reusedAfterEdit, 1), 5);
  assert.equal(countState(freshAfterEdit, 1), 5);
  assert.deepEqual([...reusedAfterEdit.grid.voxels], [...freshAfterEdit.grid.voxels]);
  assert.deepEqual(reusedAfterEdit.grid.states, freshAfterEdit.grid.states);

  // Invalid imported prefab edit surfaces the same diagnostic as fresh evaluation.
  files.set('pillar.ashfox', prefabSource(4, 'unknown_prefab_block'));
  assertInvalidMatchesFresh('prefab_host.ashfox', readSource, cache);
}

// 3. Unverified external cache entries never authorize reuse.
{
  const files = new Map<string, string>([['a.ashfox', rootStructureSource(1)]]);
  const readSource = (path: string) => files.get(path);
  const stale = evalWithCache('a.ashfox', readSource, createDirectoryWorkspaceCache());
  files.set('a.ashfox', rootStructureSource(3));
  const injectedCache = createDirectoryWorkspaceCache();
  injectedCache.evaluatedGrids.set('a.ashfox', stale);
  const evaluated = evalWithCache('a.ashfox', readSource, injectedCache);
  assert.equal(countState(evaluated, 1), 80);
}

// 4. Readonly buffer mutation check still triggers on cache hits.
{
  const files = new Map<string, string>([['ro.ashfox', rootStructureSource(1)]]);
  const readSource = (path: string) => files.get(path);
  const cache = createDirectoryWorkspaceCache();
  const graph = collectStructureGraph('ro.ashfox', readSource, [], { cache });
  const cached = evaluateStructure(
    testStructureCatalog,
    'ro.ashfox',
    graph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
  Reflect.set(cached.grid.voxels, 0, 99);
  assert.throws(
    () =>
      evaluateStructure(
        testStructureCatalog,
        'ro.ashfox',
        graph.units,
        resolveStructureImportPath,
        cache.evaluatedGrids,
      ),
    /Published cache buffer mutated/,
  );
}
