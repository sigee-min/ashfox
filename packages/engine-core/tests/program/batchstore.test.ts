import assert from 'node:assert/strict';
import { BatchStore, createBatchDraft } from '../../src/compiler/structure/mesh/batch';

const testLayerIndexAndPrimaryMap = (): void => {
  const store = new BatchStore();
  const oakFirst = store.get('opaque', 'oak_planks');
  const oakSecond = store.get('opaque', 'oak_planks');

  assert.equal(oakFirst, oakSecond, 'BatchStore must reuse the same BatchDraft per layer+tile');
  assert.equal(oakFirst.layer, 'opaque');
  assert.equal(oakFirst.tileId, 'oak_planks');
  assert.equal(oakFirst.textureId, 'struct_opaque_oak_planks');
  assert.equal(store.batches.get('opaque:struct_opaque_oak_planks'), oakFirst);
  assert.equal(store.batches.size, 1);

  const emissiveOak = store.get('emissive', 'oak_planks');
  assert.notEqual(emissiveOak, oakFirst);
  assert.equal(emissiveOak.layer, 'emissive');
  assert.equal(emissiveOak.textureId, 'struct_emissive_oak_planks');

  const glass = store.get('translucent', 'stained_glass');
  assert.equal(glass.textureId, 'struct_translucent_stained_glass');
  assert.equal(store.batches.get('translucent:struct_translucent_stained_glass'), glass);
  assert.equal(store.batches.size, 3);
};

const testGetOrCreateRawAndValues = (): void => {
  const store = new BatchStore();
  let calls = 0;
  const createLod2 = () => {
    calls += 1;
    return createBatchDraft('opaque', '', '');
  };

  const first = store.getOrCreateRaw('lod2', createLod2);
  const second = store.getOrCreateRaw('lod2', createLod2);
  assert.equal(first, second);
  assert.equal(calls, 1);

  const glass = store.get('cutout', 'glass');
  assert.deepEqual([...store.values()], [first, glass]);
};

testLayerIndexAndPrimaryMap();
testGetOrCreateRawAndValues();
