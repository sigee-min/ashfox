import assert from 'node:assert/strict';
import { MAX_CHUNK_GLB_BYTES } from '../../src/audit/world/chunkPerf';
import { collectCivilAuditGates, createCivilPathQueries } from '../../src/audit/world/civilAudit';
import { resolveTreeAsset, TREE_SPECIES_META } from '../../src/compiler/world/treeCatalog';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { villageTreeSpaceOf } from '../../src/compiler/world/village/villageTrees';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';

// Shared by the village tree units (villagetrees, villagetrees2).
export const villageTrees = (product: WorldProduct) =>
  product.settlements.flatMap((s) =>
    (s.village?.props ?? []).filter((p) => p.kind === 'tree').map((p) => ({ s, p })),
  );

export const assertSettlementTreeTiers = (product: WorldProduct): void => {
  for (const { s, p } of villageTrees(product)) {
    const species = resolveTreeAsset(p.asset);
    assert.ok(species, p.id);
    assert.equal(
      TREE_SPECIES_META[species].tier,
      s.regime === 'modern_urban' ? 'street' : 'courtyard',
      `${product.id} ${s.name} ${p.id}`,
    );
  }
};

export const densityGateOf = (product: WorldProduct) =>
  collectCivilAuditGates(product, createCivilPathQueries(product)).find(
    (g) => g.id === 'village_tree_density',
  )!;

const glbJson = (bytes: Uint8Array): { materials?: { name?: string }[] } => {
  const buf = Buffer.from(bytes);
  return JSON.parse(buf.toString('utf8', 20, 20 + buf.readUInt32LE(12)));
};

/**
 * #506 density gate and planted spaces for one showcase world, then the chunk GLB budget with
 * its village and street trees stamped.
 */
export const assertShowcaseVillageTrees = (product: WorldProduct): void => {
  assertSettlementTreeTiers(product);
  const gate = densityGateOf(product);
  assert.equal(gate.passed, true, `${product.id} passes village_tree_density: ${gate.message}`);
  const trees = villageTrees(product);
  assert.ok(
    trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'plaza'),
    `${product.id} plants plaza trees`,
  );
  assert.ok(
    trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'alley'),
    `${product.id} plants alley trees`,
  );
  if (product.id !== 'metro_crossing') {
    assert.ok(
      trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'yard'),
      `${product.id} plants yard trees`,
    );
  }
  const { size, chunkSize } = product.heightfield;
  const chunks = new Set(
    trees.map(({ p }) =>
      [p.position[0], p.position[2]].map((v) => Math.floor((v + size / 2) / chunkSize)).join(':'),
    ),
  );
  assert.ok(chunks.size > 0, `${product.id} plants village trees`);
  for (const key of chunks) {
    const [cx, cz] = key.split(':').map(Number) as [number, number];
    const chunk = buildWorldChunkArtifact(product, cx, cz);
    const label = `${product.id} ${chunk.glbPath}`;
    assert.ok(chunk.glbBytes.length <= MAX_CHUNK_GLB_BYTES, `${label}: ${chunk.glbBytes.length}`);
    const materials = glbJson(chunk.glbBytes).materials ?? [];
    assert.ok(
      materials.some((m) => m.name === 'world_leaf_block'),
      `${label} stamps leaves`,
    );
  }
};
