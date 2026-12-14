import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import {
  compileAssetWorkspaceEntry,
  compileStructureUnits,
  openAssetProject,
  parseStructureSource,
} from '../../src';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import type { EvaluatedStructureResult } from '../../src/compiler/structure/contract';
import { deepFreeze, freeze } from '../../src/immutable';
import { validAssetWorkspace } from './asset/fixture';

const testPrimitiveArrayFastPath = (): void => {
  const primitives = [1, 'two', true, false, null, undefined];
  const frozenPrimitives = deepFreeze(primitives);
  assert.equal(frozenPrimitives, primitives);
  assert.equal(Object.isFrozen(frozenPrimitives), true);

  const mixed = [42, 'label', null, { nested: [1, 2, { leaf: 'ok' }] }, new Float32Array([1, 2])];
  const frozenMixed = deepFreeze(mixed);
  assert.equal(frozenMixed, mixed);
  assert.equal(Object.isFrozen(frozenMixed), true);
  assert.equal(Object.isFrozen(frozenMixed[3]), true);
  const nested = frozenMixed[3] as { nested: [number, number, { leaf: string }] };
  assert.equal(Object.isFrozen(nested.nested), true);
  assert.equal(Object.isFrozen(nested.nested[2]), true);
  assert.equal(deepFreeze(frozenMixed), frozenMixed);
};

const testShallowWrapperThenBoundaryDeepFreeze = (): void => {
  const inner = { items: [1, 2, { flag: true }] };
  const shallow = freeze({ inner });
  assert.equal(Object.isFrozen(shallow), true);
  assert.equal(Object.isFrozen(shallow.inner), false);

  const sealed = deepFreeze(shallow);
  assert.equal(sealed, shallow);
  assert.equal(Object.isFrozen(sealed.inner), true);
  assert.equal(Object.isFrozen(sealed.inner.items), true);
  assert.equal(Object.isFrozen(sealed.inner.items[2]), true);

  const cyclic: { self?: unknown; nums: number[] } = { nums: [1, 2, 3] };
  cyclic.self = cyclic;
  assert.equal(Object.isFrozen(deepFreeze(cyclic)), true);
  assert.equal(Object.isFrozen(cyclic.nums), true);
};

const testBoundaryFreezing = (): void => {
  const selector = { packageName: 'wolf', entryName: 'wolf' };
  const compiled = compileAssetWorkspaceEntry(validAssetWorkspace(), selector);
  assert.equal(compiled.ok, true);
  if (compiled.ok) {
    assert.equal(Object.isFrozen(compiled), true);
    assert.equal(Object.isFrozen(compiled.model), true);
    assert.equal(Object.isFrozen(compiled.model.scene), true);
    assert.equal(Object.isFrozen(compiled.model.scene.nodes), true);
    assert.equal(Object.isFrozen(compiled.model.textures), true);
    assert.equal(Object.isFrozen(compiled.build), true);
  }

  const opened = openAssetProject({
    workspace: validAssetWorkspace(),
    entry: selector,
    identity: { id: 'p:wolf', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (opened.ok) {
    assert.equal(Object.isFrozen(opened.project), true);
    assert.equal(Object.isFrozen(opened.project.document), true);
    assert.equal(Object.isFrozen(opened.project.document.scene.nodes), true);
  }

  const src = `ashfox 1
structure box_hut {
  size = (3b, 3b, 3b);
  palette { oak = "minecraft:oak_planks"; }
  box { from = (0b, 0b, 0b); to = (2b, 2b, 2b); block = oak; }
}`;
  const units = new Map([['box_hut.ashfox', parseStructureSource(src, 'box_hut.ashfox')]]);
  const gridCache = new Map<string, EvaluatedStructureResult>();
  const evaluated = evaluateStructure(
    testStructureCatalog,
    'box_hut.ashfox',
    units,
    (_o, p) => p,
    gridCache,
  );
  assert.equal(Object.isFrozen(evaluated), true);
  assert.equal(Object.isFrozen(evaluated.grid), true);
  assert.equal(Object.isFrozen(evaluated.grid.states), true);

  const product = compileStructureUnits(
    testStructureCatalog,
    'box_hut.ashfox',
    units,
    {},
    (_o, p) => p,
  );
  const firstTex = Object.values(product.bakedMesh.textures)[0];
  assert.ok(firstTex?.raster);
  assert.equal(Object.isFrozen(firstTex.raster), true);
  assert.equal(Object.isFrozen(firstTex.raster.canvasDetails), true);
};

testPrimitiveArrayFastPath();
testShallowWrapperThenBoundaryDeepFreeze();
testBoundaryFreezing();
