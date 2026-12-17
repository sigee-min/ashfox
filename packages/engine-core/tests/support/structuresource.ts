import { createHash } from 'node:crypto';
import type { StructureBuildSource } from '../../src/export/targets/gltf/structure/structureGltf';

/** Deterministic structure source identity for export tests that have no workspace closure. */
export const testStructureSource = (name: string): StructureBuildSource => ({
  packageName: 'test',
  entryName: name,
  path: `${name}.ashfox`,
  closureHash: `sha256:${createHash('sha256').update(name).digest('hex')}`,
});
