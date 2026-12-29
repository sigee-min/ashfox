import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildStructureGlbBytes } from '../../src';
import { assertValidGlb, parseGlbJson, type GlbDoc } from './glb';
import {
  compileDirectoryDiskCached,
  loadShowcaseWorkspaceCached,
  loadSlicedShowcaseWorkspace,
} from './showcasecache';

export const meshVertCount = (doc: GlbDoc, meshIdx: number | undefined): number => {
  if (meshIdx === undefined) return 0;
  return (doc.meshes[meshIdx]?.primitives ?? []).reduce(
    (sum, p) => sum + (doc.accessors[p.attributes.POSITION!]?.count ?? 0),
    0,
  );
};

export const testShowcaseInteriorsInGlb = async (
  structures: string[],
  input?: ReturnType<typeof loadShowcaseWorkspaceCached>,
) => {
  const slice = loadSlicedShowcaseWorkspace({ structures }, {}, input);
  const compiled = compileDirectoryDiskCached(slice.cfg, slice.files);
  for (const name of structures) {
    const entry = compiled.products.find(
      (p) => p.kind === 'structure' && p.entry.entryName === name,
    );
    assert.ok(entry?.kind === 'structure', `missing showcase structure ${name}`);
    if (name === 'trim_room')
      assert.deepEqual(entry.structure.grid.roomRecords![0]!.occluders, [[82, 16, 66, 94, 20, 78]]);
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
  return compiled.products;
};

/**
 * Every structure that furnishes a room: the showcase and `trim_room`, which is authored outside std
 * and the showcase.
 */
export const testInteriorLayoutsInGlb = async (group: 'root' | 'nested') => {
  const { cfg, files: showcase } = loadShowcaseWorkspaceCached();
  const authored = ['models/test_plinth', 'structures/trim_room'].map((name) => ({
    path: `assets/${name}.ashfox`,
    source: fs.readFileSync(path.join(__dirname, `interior/assets/${name}.ashfox`), 'utf8'),
  }));
  const files = [...showcase, ...authored];
  const config = JSON.parse(cfg);
  const [models, structures] = ['models', 'structures'].map((name) =>
    config.packages.find((p: { name: string }) => p.name === name),
  );
  models.manifest.modules.push({ subpath: './test_plinth', path: 'test_plinth.ashfox' });
  const furnished = files
    .filter((f) => f.path.startsWith(`${structures.root}/`) && /^\s*interior \{/m.test(f.source))
    .map((f) => f.path.slice(structures.root.length + 1));
  const entries = furnished.map((file) => ({ name: path.basename(file, '.ashfox'), path: file }));
  structures.manifest.entries = entries;
  const names = entries
    .filter((entry) => (entry.path.includes('/') ? 'nested' : 'root') === group)
    .map((entry) => entry.name);
  structures.manifest.modules = structures.manifest.modules.filter(
    (m: { path: string }) => !furnished.includes(m.path),
  );
  const input = { cfg: JSON.stringify(config), files };
  const products = await testShowcaseInteriorsInGlb(names, input);
  console.log(`interior GLB ok (${group}: ${names.length} room layouts)`);
  if (group === 'root') testSplitRails(input);
  return products;
};

const testSplitRails = (input: ReturnType<typeof loadShowcaseWorkspaceCached>): void => {
  // Two separated rails turned east between runs of solid wall.
  const slice = loadSlicedShowcaseWorkspace({ structures: ['trim_room'] }, {}, input);
  const split = slice.files.map(({ path, source }) => ({
    path,
    source: path.endsWith('/test_plinth.ashfox')
      ? source
          .replace('12u, 4u, 12u', '2u, 4u, 12u')
          .replace(
            'cube slab',
            'cube rail { at = (4u, 0u, -6u); size = (2u, 4u, 12u); surface = stone.slab; } cube slab',
          )
      : path.endsWith('/trim_room.ashfox')
        ? source
            .replace('solids.block_stone', 'solids.block_barrel(facing = east, open = false)')
            .replace(
              'set {',
              'box { from = (5b, 1b, 4b); to = (5b, 4b, 4b); block = boards; } set {',
            )
            .replace('5b, 1b, 4b); block = plinth', '5b, 3b, 4b); block = plinth')
        : source,
  }));
  const room = compileDirectoryDiskCached(slice.cfg, split).products.find(
    (p) => p.kind === 'structure',
  );
  assert.ok(room?.kind === 'structure');
  assert.deepEqual(room.structure.grid.roomRecords![0]!.occluders, [
    [80, 16, 64, 96, 48, 80],
    [82, 48, 76, 94, 52, 78],
    [82, 48, 66, 94, 52, 68],
    [80, 64, 64, 96, 80, 80],
  ]);
};
