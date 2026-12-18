import assert from 'node:assert/strict';
import { buildStructureGlbBytes } from '../../src';
import { assertValidGlb, parseGlbJson, type GlbDoc } from './glb';
import { sliceShowcaseWorkspaceCached } from './showcasecache';

export const meshVertCount = (doc: GlbDoc, meshIdx: number | undefined): number => {
  if (meshIdx === undefined) return 0;
  return (doc.meshes[meshIdx]?.primitives ?? []).reduce(
    (sum, p) => sum + (doc.accessors[p.attributes.POSITION!]?.count ?? 0),
    0,
  );
};

export const testShowcaseInteriorsInGlb = async (structures: string[]): Promise<void> => {
  const compiled = sliceShowcaseWorkspaceCached({ structures });
  for (const name of structures) {
    const entry = compiled.products.find(
      (p) => p.kind === 'structure' && p.entry.entryName === name,
    );
    assert.ok(entry?.kind === 'structure', `missing showcase structure ${name}`);
    const glb = buildStructureGlbBytes(entry.structure);
    const doc = parseGlbJson(glb);
    const intGroup = doc.nodes.find((n) => n.name === `${name}_interior_props`);
    assert.ok(intGroup, `${name} exports ${name}_interior_props`);
    assert.equal(intGroup.extras?.cullDistanceM, 64);
    const intMesh = (intGroup.children ?? [])
      .map((i) => doc.nodes[i])
      .find((n) => n?.name === `${name}_interior_mesh`);
    assert.ok(
      intMesh && meshVertCount(doc, intMesh.mesh) > 1000,
      `${name} interior mesh preserves rich 1/16 sub-voxel + furniture geometry`,
    );
    await assertValidGlb(glb, name, { allowWarnings: false });
  }
};
