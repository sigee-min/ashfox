import assert from 'node:assert/strict';
import { attachStructureLods } from '../../src/export/targets/gltf/lod/lodEmit';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import {
  DEFAULT_LOD_HYSTERESIS,
  DEFAULT_STRUCTURE_LOD_DISTANCES,
} from '../../src/export/targets/gltf/lod/lodState';
import { buildStructureGltf } from '../../src/export/targets/gltf/structure/structureGltf';
import { loadShowcaseWorkspaceCached, sliceShowcaseWorkspaceCached } from './showcasecache';

interface ValidatorReport {
  issues: {
    numErrors: number;
    numWarnings: number;
    messages: { severity: number; code: string; message: string }[];
  };
}

export const validator = require('gltf-validator') as {
  validateBytes: (
    data: Uint8Array,
    opts?: { externalResourceFunction?: (uri: string) => Promise<Uint8Array> },
  ) => Promise<ValidatorReport>;
};

export const triCountOf = (batches: readonly { indices: readonly number[] }[]): number =>
  batches.reduce((sum, batch) => sum + batch.indices.length / 3, 0);

/** The showcase structure entries, dealt round-robin into `total` parts; returns part `index`. */
const showcaseStructurePart = (index: number, total: number): readonly string[] => {
  const config = JSON.parse(loadShowcaseWorkspaceCached().cfg) as {
    readonly packages: readonly {
      readonly name: string;
      readonly manifest: { readonly entries: readonly { readonly name: string }[] };
    }[];
  };
  const entries = config.packages.find((pkg) => pkg.name === 'structures')!.manifest.entries;
  assert.ok(index >= 1 && index <= total && entries.length >= total);
  return entries.filter((_, i) => i % total === index - 1).map((entry) => entry.name);
};

/**
 * Every showcase structure of round-robin part `index` of `total` bakes a trimmed LOD1, a
 * single untextured LOD2 and a validator-clean three-tier GLB. Only that part compiles, and
 * the parts together cover every showcase structure once.
 */
export const assertShowcaseStructureLods = async (index: number, total: number): Promise<void> => {
  const names = showcaseStructurePart(index, total);
  const compiled = sliceShowcaseWorkspaceCached({ structures: names });
  const products = compiled.products.flatMap((product) =>
    product.kind === 'structure' && names.includes(product.entry.entryName) ? [product] : [],
  );
  assert.deepEqual(
    products.map((product) => product.entry.entryName).sort(),
    [...names].sort(),
    `every structure of part ${index}/${total} compiles`,
  );

  for (const product of products) {
    const s = product.structure;
    assert.ok(s.lodLevels, `${product.entry.entryName} missing lodLevels`);
    const lod1 = s.lodLevels.lod1;
    const lod2 = s.lodLevels.lod2;
    const t0 = triCountOf(s.bakedMesh.batches);
    const t1 = triCountOf(lod1.batches);
    const t2 = triCountOf(lod2.batches);

    assert.equal(lod1.trimCount, 0, `${product.entry.entryName} LOD1 must omit trims`);
    // Organic tree crowns cannot greedy-merge like flat walls; their LOD1 budget is foliage-aware.
    const lod1Budget = s.grid.auditProfile === 'tree' ? 0.6 : 0.25;
    assert.ok(
      t1 > 0 && t1 <= t0 * lod1Budget,
      `${product.entry.entryName} LOD1 ${t1}/${t0} > ${lod1Budget * 100}%`,
    );
    assert.equal(lod2.batches.length, 1, `${product.entry.entryName} LOD2 must merge to 1 batch`);
    assert.equal(lod2.batches[0]!.layer, 'opaque');
    assert.equal(lod2.batches[0]!.textureId, '');
    assert.equal(lod2.batches[0]!.uvs.length, 0);
    assert.equal(lod2.batches[0]!.colors.length, lod2.batches[0]!.positions.length);
    assert.equal(Object.keys(lod2.textures).length, 0);
    assert.equal(lod2.instances.length, 0);
    assert.ok(t2 > 0 && t2 <= t1);

    const gltf = buildStructureGltf(s).compiled;
    const withLod = attachStructureLods(gltf, s);
    assert.ok(
      !(withLod.document.extensionsUsed as readonly string[] | undefined)?.includes('MSFT_lod'),
    );
    const names = new Set(withLod.document.nodes.map((n) => n.name));
    assert.ok(names.has(`${s.id}_LOD0`) && names.has(`${s.id}_LOD1`) && names.has(`${s.id}_LOD2`));
    const rootIdx = withLod.document.scenes[0]?.nodes?.[0] ?? 0;
    const wrap = withLod.document.nodes[rootIdx]!;
    assert.equal(wrap.name, s.id);
    const tierIdx = (t: string) =>
      withLod.document.nodes.findIndex((n) => n.name === `${s.id}_${t}`);
    const tiers = [tierIdx('LOD0'), tierIdx('LOD1'), tierIdx('LOD2')];
    assert.ok(
      tiers.every((t) => wrap.children?.includes(t)),
      `${s.id} root must directly parent [LOD0, LOD1, LOD2]`,
    );
    assert.equal(withLod.document.nodes[tierIdx('LOD0')]!.extras?.ashfoxTier, 0);
    assert.equal(withLod.document.nodes[tierIdx('LOD1')]!.extras?.ashfoxTier, 1);
    assert.equal(withLod.document.nodes[tierIdx('LOD2')]!.extras?.ashfoxTier, 2);
    assert.equal(withLod.document.nodes[tierIdx('LOD2')]!.extras?.ashfoxCastShadow, false);
    assert.deepEqual(wrap.extras?.ashfoxLod?.distances, DEFAULT_STRUCTURE_LOD_DISTANCES);
    assert.equal(wrap.extras?.ashfoxLod?.hysteresis, DEFAULT_LOD_HYSTERESIS);

    const report = await validator.validateBytes(
      encodeGlbContainer(withLod.document, withLod.binary),
    );
    assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages));
    assert.equal(report.issues.numWarnings, 0, JSON.stringify(report.issues.messages));
  }
};
