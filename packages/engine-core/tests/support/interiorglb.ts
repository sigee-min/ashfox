import assert from 'node:assert/strict';
import { buildStructureGlbBytes } from '../../src';
import { sliceShowcaseWorkspaceCached } from './showcasecache';
export const validator = require('gltf-validator') as {
  validateBytes: (data: Uint8Array) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

interface ParsedGlb {
  readonly nodes: readonly {
    readonly name?: string;
    readonly mesh?: number;
    readonly children?: readonly number[];
    readonly extras?: {
      readonly ashfoxRole?: string;
      readonly cullDistanceM?: number;
      readonly castShadowInWorld?: boolean;
    };
    readonly extensions?: { readonly EXT_mesh_gpu_instancing?: unknown };
  }[];
  readonly meshes: readonly {
    readonly name?: string;
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
    }[];
  }[];
  readonly accessors: readonly { readonly count: number }[];
}

export const parseGlb = (glb: Uint8Array): ParsedGlb => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    new TextDecoder().decode(glb.subarray(20, 20 + dv.getUint32(12, true))),
  ) as ParsedGlb;
};

export const meshVertCount = (doc: ParsedGlb, meshIdx: number | undefined): number => {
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
    const doc = parseGlb(glb);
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
    const rep = await validator.validateBytes(glb);
    assert.equal(rep.issues.numErrors, 0, `${name} errors: ${JSON.stringify(rep.issues.messages)}`);
    assert.equal(
      rep.issues.numWarnings,
      0,
      `${name} warnings: ${JSON.stringify(rep.issues.messages)}`,
    );
  }
};
