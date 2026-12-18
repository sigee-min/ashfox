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

// 1. Root edit at the same path (issue #2743 reproduction: 40 -> 80 voxels, 175 cells).
{
  const files = new Map<string, string>([['a.ashfox', rootStructureSource(1)]]);
  const readSource = (path: string) => files.get(path);
  const cache = createDirectoryWorkspaceCache();

  const initialGraph = collectStructureGraph('a.ashfox', readSource, [], { cache });
  const initial = evaluateStructure(
    testStructureCatalog,
    'a.ashfox',
    initialGraph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
  assert.equal(initial.grid.voxels.length, 175);
  assert.equal(countState(initial, 1), 40);

  // Unchanged-input reuse returns the same frozen evaluation result.
  const repeatGraph = collectStructureGraph('a.ashfox', readSource, [], { cache });
  const repeated = evaluateStructure(
    testStructureCatalog,
    'a.ashfox',
    repeatGraph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
  assert.strictEqual(repeated, initial);

  // Change upper x from 1b to 3b at the same root path.
  files.set('a.ashfox', rootStructureSource(3));
  const editedGraph = collectStructureGraph('a.ashfox', readSource, [], { cache });
  const reusedAfterEdit = evaluateStructure(
    testStructureCatalog,
    'a.ashfox',
    editedGraph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
  const freshCache = createDirectoryWorkspaceCache();
  const freshGraph = collectStructureGraph('a.ashfox', readSource, [], { cache: freshCache });
  const freshAfterEdit = evaluateStructure(
    testStructureCatalog,
    'a.ashfox',
    freshGraph.units,
    resolveStructureImportPath,
    freshCache.evaluatedGrids,
  );

  assert.equal(reusedAfterEdit.grid.voxels.length, 175);
  assert.equal(freshAfterEdit.grid.voxels.length, 175);
  assert.equal(countState(reusedAfterEdit, 1), 80);
  assert.equal(countState(freshAfterEdit, 1), 80);
  assert.deepEqual([...reusedAfterEdit.grid.voxels], [...freshAfterEdit.grid.voxels]);
  assert.deepEqual(reusedAfterEdit.grid.states, freshAfterEdit.grid.states);

  // Invalid root edit surfaces the same diagnostic as fresh evaluation.
  files.set('a.ashfox', rootStructureSource(3, 'nonexistent_block'));
  const invalidReusedGraph = collectStructureGraph('a.ashfox', readSource, [], { cache });
  const invalidReusedErr = captureError(() =>
    evaluateStructure(
      testStructureCatalog,
      'a.ashfox',
      invalidReusedGraph.units,
      resolveStructureImportPath,
      cache.evaluatedGrids,
    ),
  );
  const invalidFreshCache = createDirectoryWorkspaceCache();
  const invalidFreshGraph = collectStructureGraph('a.ashfox', readSource, [], {
    cache: invalidFreshCache,
  });
  const invalidFreshErr = captureError(() =>
    evaluateStructure(
      testStructureCatalog,
      'a.ashfox',
      invalidFreshGraph.units,
      resolveStructureImportPath,
      invalidFreshCache.evaluatedGrids,
    ),
  );
  assert.ok(invalidReusedErr instanceof StructureInputError);
  assert.ok(invalidFreshErr instanceof StructureInputError);
  assert.equal(invalidReusedErr.detail.code, invalidFreshErr.detail.code);
  assert.equal(invalidReusedErr.detail.file, invalidFreshErr.detail.file);
  assert.equal(invalidReusedErr.message, invalidFreshErr.message);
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

  const initialGraph = collectStructureGraph('prefab_host.ashfox', readSource, [], { cache });
  const initial = evaluateStructure(
    testStructureCatalog,
    'prefab_host.ashfox',
    initialGraph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
  assert.equal(countState(initial, 1), 2);

  // Unchanged prefab + host reuses the cached grid.
  const repeatGraph = collectStructureGraph('prefab_host.ashfox', readSource, [], { cache });
  const repeated = evaluateStructure(
    testStructureCatalog,
    'prefab_host.ashfox',
    repeatGraph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
  assert.strictEqual(repeated, initial);

  // Edit imported prefab at the same path.
  files.set('pillar.ashfox', prefabSource(4));
  const editedGraph = collectStructureGraph('prefab_host.ashfox', readSource, [], { cache });
  const reusedAfterEdit = evaluateStructure(
    testStructureCatalog,
    'prefab_host.ashfox',
    editedGraph.units,
    resolveStructureImportPath,
    cache.evaluatedGrids,
  );
  const freshCache = createDirectoryWorkspaceCache();
  const freshGraph = collectStructureGraph('prefab_host.ashfox', readSource, [], {
    cache: freshCache,
  });
  const freshAfterEdit = evaluateStructure(
    testStructureCatalog,
    'prefab_host.ashfox',
    freshGraph.units,
    resolveStructureImportPath,
    freshCache.evaluatedGrids,
  );
  assert.equal(countState(reusedAfterEdit, 1), 5);
  assert.equal(countState(freshAfterEdit, 1), 5);
  assert.deepEqual([...reusedAfterEdit.grid.voxels], [...freshAfterEdit.grid.voxels]);
  assert.deepEqual(reusedAfterEdit.grid.states, freshAfterEdit.grid.states);

  // Invalid imported prefab edit surfaces the same diagnostic as fresh evaluation.
  files.set('pillar.ashfox', prefabSource(4, 'unknown_prefab_block'));
  const invalidReusedGraph = collectStructureGraph('prefab_host.ashfox', readSource, [], { cache });
  const invalidReusedErr = captureError(() =>
    evaluateStructure(
      testStructureCatalog,
      'prefab_host.ashfox',
      invalidReusedGraph.units,
      resolveStructureImportPath,
      cache.evaluatedGrids,
    ),
  );
  const invalidFreshCache = createDirectoryWorkspaceCache();
  const invalidFreshGraph = collectStructureGraph('prefab_host.ashfox', readSource, [], {
    cache: invalidFreshCache,
  });
  const invalidFreshErr = captureError(() =>
    evaluateStructure(
      testStructureCatalog,
      'prefab_host.ashfox',
      invalidFreshGraph.units,
      resolveStructureImportPath,
      invalidFreshCache.evaluatedGrids,
    ),
  );
  assert.ok(invalidReusedErr instanceof StructureInputError);
  assert.ok(invalidFreshErr instanceof StructureInputError);
  assert.equal(invalidReusedErr.detail.code, invalidFreshErr.detail.code);
  assert.equal(invalidReusedErr.detail.file, invalidFreshErr.detail.file);
  assert.equal(invalidReusedErr.message, invalidFreshErr.message);
}

// 3. Unverified external cache entries never authorize reuse.
{
  const files = new Map<string, string>([['a.ashfox', rootStructureSource(1)]]);
  const readSource = (path: string) => files.get(path);
  const donorCache = createDirectoryWorkspaceCache();
  const donorGraph = collectStructureGraph('a.ashfox', readSource, [], { cache: donorCache });
  const stale = evaluateStructure(
    testStructureCatalog,
    'a.ashfox',
    donorGraph.units,
    resolveStructureImportPath,
    donorCache.evaluatedGrids,
  );
  files.set('a.ashfox', rootStructureSource(3));
  const injectedCache = createDirectoryWorkspaceCache();
  injectedCache.evaluatedGrids.set('a.ashfox', stale);
  const currentGraph = collectStructureGraph('a.ashfox', readSource, [], { cache: injectedCache });
  const evaluated = evaluateStructure(
    testStructureCatalog,
    'a.ashfox',
    currentGraph.units,
    resolveStructureImportPath,
    injectedCache.evaluatedGrids,
  );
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
