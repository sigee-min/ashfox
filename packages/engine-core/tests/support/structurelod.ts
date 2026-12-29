import assert from 'node:assert/strict';
import { evaluateGlbPerformance, structurePerformanceBudget } from '../../src';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { buildStructureGlbBytes } from '../../src/export/targets/gltf/structure/structureGltf';
import { assertValidGlb, parseGlbJson } from './glb';
import { showcaseEntryNames, sliceShowcaseWorkspaceCached } from './showcasecache';

export const assertShowcaseStructureLods = async (scale: boolean) => {
  const entries = showcaseEntryNames('structures');
  assert.ok(entries.length >= 2);
  const names = scale ? entries.slice(2) : entries.slice(0, 2);
  const compiled = sliceShowcaseWorkspaceCached({ structures: names });
  const products = compiled.products.flatMap((product) =>
    product.kind === 'structure' && names.includes(product.entry.entryName) ? [product] : [],
  );
  assert.deepEqual(
    products.map((product) => product.entry.entryName).sort(),
    [...names].sort(),
    'every selected structure compiles',
  );

  for (const product of products) {
    const s = product.structure;
    assert.ok(s.lodLevels, `${product.entry.entryName} missing lodLevels`);
    const glbBytes = buildStructureGlbBytes(s, { includeLods: true });
    const { metrics, violations } = evaluateGlbPerformance(
      glbBytes,
      structurePerformanceBudget(s.grid.auditProfile),
    );
    assert.ok(
      metrics.lod1Triangles > 0 &&
        metrics.lod2Triangles > 0 &&
        metrics.lod2Triangles <= metrics.lod1Triangles,
    );
    assert.deepEqual(
      violations.filter((v) => v.metric === 'lod1Ratio' || v.metric === 'lod2DrawCalls'),
      [],
      s.id,
    );

    const doc = parseGlbJson<GltfDocument>(glbBytes);
    assert.ok(!(doc.extensionsUsed as readonly string[] | undefined)?.includes('MSFT_lod'));
    const names = new Set(doc.nodes.map((n) => n.name));
    assert.ok(names.has(`${s.id}_LOD0`) && names.has(`${s.id}_LOD1`) && names.has(`${s.id}_LOD2`));
    const rootIdx = doc.scenes[0]?.nodes?.[0] ?? 0;
    const wrap = doc.nodes[rootIdx]!;
    assert.equal(wrap.name, s.id);
    const tierIdx = (t: string) => doc.nodes.findIndex((n) => n.name === `${s.id}_${t}`);
    const tiers = [tierIdx('LOD0'), tierIdx('LOD1'), tierIdx('LOD2')];
    assert.ok(
      tiers.every((t) => wrap.children?.includes(t)),
      `${s.id} root must directly parent [LOD0, LOD1, LOD2]`,
    );
    assert.equal(doc.nodes[tierIdx('LOD0')]!.extras?.ashfoxTier, 0);
    assert.equal(doc.nodes[tierIdx('LOD1')]!.extras?.ashfoxTier, 1);
    assert.equal(doc.nodes[tierIdx('LOD2')]!.extras?.ashfoxTier, 2);
    assert.equal(doc.nodes[tierIdx('LOD2')]!.extras?.ashfoxCastShadow, false);
    assert.deepEqual(wrap.extras?.ashfoxLod?.distances, [0, 28, 75]);
    assert.equal(wrap.extras?.ashfoxLod?.hysteresis, 0.15);

    await assertValidGlb(glbBytes, s.id, { allowWarnings: false });
  }
  return products.find((p) => p.entry.entryName === names[0])!;
};
