import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NPC_CLIPS } from '../../../library/sdk/spec/lifeModels';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { modelFrame } from '../../src/compiler/world/modelFrame';
import { ProjectExportError } from '../../src/export/contract';
import { bakeModelCrowdBat } from '../../src/export/targets/gltf/animation/crowdBat';
import { compiledModelToProjectDocument } from '../../src/project/create';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { packWorldSurfaces } from '../../src/export/targets/gltf/world/surfacePacking';
import { encodeChunkDraft } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { prepareWorldChunk } from '../../src/export/targets/gltf/world/worldGltf';
import { collectStandingProps } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { makeDirectoryConfig } from '../project/harness';
import { testFixtures } from '../support/fixtures';
import { compileDirectoryWorkspace } from '../support/camera';
import { glbDecoderReady, parseGlb, readAccessor, type GlbDoc } from '../support/glb';
import { compileWithStdLook } from '../support/look';
import { registerTest } from '../support/pending';
import { testPropModels } from '../support/propbundle';
import { loadStdLibsCached } from '../support/stdlibs';
import { assertDistrict } from '../support/villagelife';
import { FLAT_TEST_TERRAIN, assertTierPlanShapes } from '../support/villageplans';
import { compileTestWorld, shelter } from '../support/world';

// 1. Every catalog prop stays inside its declared footprint.
const propModels = testPropModels();
for (const asset of Object.keys(testFixtures)) {
  const { solid, emissive } = resolvePropBundle(
    asset,
    propModels,
    testFixtures[asset]?.mountHeightM?.[1],
  );
  assert.ok(solid.indices.length > 0, `${asset} has geometry`);
  const positions = [...solid.positions, ...(emissive?.positions ?? [])];
  const [halfX, halfZ] = testFixtures[asset]!.half;
  for (let i = 0; i < positions.length; i += 3) {
    assert.ok(Math.abs(positions[i]!) <= halfX + 0.15, asset);
    assert.ok(Math.abs(positions[i + 2]!) <= halfZ + 0.15, asset);
  }
}

// 2. Unknown prop fails audit gate instead of silently drawing; known props draw cleanly.
const buildPoi = (asset: string) => {
  const model = propModels.get(asset);
  const size = model ? modelFrame(model).geometry.footprint : [1, 1];
  return compileTestWorld(
    parseWorldSource(
      `ashfox 1\nworld poi_probe { ${FLAT_TEST_TERRAIN} poi relic { asset = ${asset}; at = (${size.map((w) => (Math.ceil(w) % 2 ? 4.5 : 4)).join(',')}); } }`,
      'poi_probe.ashfox',
    ),
  );
};
const drawnGate = (prod: WorldProduct) =>
  evaluateWorldAudit(prod).hardGates.find((g) => g.id === 'drawn_prop_assets')!;
const exportChunkDrafts = (prod: WorldProduct, settings?: { world: { terrainTilePx: 128 } }) => {
  const drafts = [];
  for (let cz = 0; cz < prod.heightfield.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < prod.heightfield.chunksPerAxis; cx += 1)
      drafts.push(prepareWorldChunk(prod, cx, cz, settings));
  }
  packWorldSurfaces(prod, drafts, settings);
  return drafts.map((c) => encodeChunkDraft(c.draft));
};

const unknown = buildPoi('mystery_obelisk');
assert.equal(drawnGate(unknown).passed, false);
assert.equal(
  exportChunkDrafts(unknown).filter((glb) => Buffer.from(glb).includes('_lod0_scatter')).length,
  0,
);
for (const asset of ['alarm_bell', 'war_banner', 'wall_lantern']) {
  const known = buildPoi(asset);
  assert.equal(drawnGate(known).passed, true);
  assert.equal(collectStandingProps(known, () => true).pois[0]!.asset, asset);
}
registerTest(
  glbDecoderReady.then(() => {
    const bell = compileWithStdLook(
      parseWorldSource(
        `ashfox 1\nworld uv_probe { ${FLAT_TEST_TERRAIN} poi relic { asset = alarm_bell; at = (4,4); } }`,
        'uv_probe.ashfox',
      ),
      { models: propModels, structures: new Map(), file: 'uv_probe.ashfox' },
    );
    const minUvMargin = (tilePx?: 128) => {
      const glbs = exportChunkDrafts(
        bell,
        tilePx ? { world: { terrainTilePx: tilePx } } : undefined,
      );
      type ScatterDoc = Pick<GlbDoc, 'accessors' | 'bufferViews' | 'meshes'> & {
        materials: {
          name: string;
          extras?: { ashfoxScatterGrid?: { packed: [number, number] } };
        }[];
      };
      const { doc, bin } = parseGlb<ScatterDoc>(
        glbs.find((g) => Buffer.from(g).includes('world_scatter'))!,
      );
      const matIdx = doc.materials.findIndex((m) => m.name === 'world_scatter');
      const prim = doc.meshes.flatMap((m) => m.primitives).find((p) => p.material === matIdx)!;
      const uv = readAccessor(doc, bin, prim.attributes.TEXCOORD_0!);
      const [cols, rows] = doc.materials[matIdx]!.extras!.ashfoxScatterGrid!.packed;
      let m = 1;
      for (let i = 0; i < uv.length; i += 2)
        m = Math.min(
          m,
          (uv[i]! * cols) % 1,
          1 - ((uv[i]! * cols) % 1),
          (uv[i + 1]! * rows) % 1,
          1 - ((uv[i + 1]! * rows) % 1),
        );
      return m;
    };
    assert.ok(minUvMargin(128) - minUvMargin() > 0.0015);
  }),
);

// 3. Overfull village fails closed + district/tier plan contracts.
assert.throws(
  () =>
    compileTestWorld(
      parseWorldSource(
        `ashfox 1\nworld full_probe { import "../structures/tavern.ashfox" as tavern; ${FLAT_TEST_TERRAIN}\n  settlement v { at = (0, 0); radius = 16; tier = village; buildings { tavern as inn; } } }`,
        'full_probe.ashfox',
      ),
      { 'structures/tavern.ashfox': shelter('tavern', 19, 22, 17) },
    ),
  (err: unknown) =>
    err instanceof WorldInputError && /room for inn \(19x17\) inside the 16m/.test(err.message),
);
assertTierPlanShapes('settlements');
assertDistrict('crossroads', { millbank: 15 });
assertDistrict('plaza_ring', { millbank: 15 });

// 4. Harbor resident uses BipedRig/HumanBody, exact NPC_CLIPS, and fail-closed BAT baking.
const showcase = path.resolve(__dirname, '../../../../docs/showcase');
const ws = JSON.parse(fs.readFileSync(path.join(showcase, '.ashfoxworkspace'), 'utf8'));
const mPkg = ws.packages.find((p: { name: string }) => p.name === 'models')!;
const has = (list: { name: string; path?: string; format?: string }[], k: string, v: string) =>
  list.some((x) => x.name === 'port_sailor' && x[k as 'path' | 'format'] === v);
assert.ok(ws.packages.some((p: { name: string }) => p.name === 'harbor'));
assert.ok(has(mPkg.manifest.entries, 'path', 'harbor/port_sailor.ashfox'));
assert.ok(has(ws.exports, 'format', 'glb'));
const entries = ['port_sailor', 'harbor_gull'].map((name) => ({
  name,
  path: `harbor/${name}.ashfox`,
}));
const files = entries.map((e) => ({
  path: 'assets/models/' + e.path,
  source: fs.readFileSync(path.join(showcase, 'assets/models/' + e.path), 'utf8'),
}));
assert.doesNotMatch(files[0]!.source, /\b(?:SailorRig|SailorSkel|SailorBody)\b/);
const cfg = makeDirectoryConfig({
  name: 'harbor',
  packageName: 'models',
  root: 'assets/models',
  entries,
  buildDir: 'dist',
});
const built = compileDirectoryWorkspace(cfg, files, loadStdLibsCached());
assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
const [gull, sailor] = built.products.filter((p) => p.kind === 'model');
assert.ok(sailor?.kind === 'model' && gull?.kind === 'model');
assert.equal(sailor.telemetry?.rigContract, 'BipedRig');
const sDoc = compiledModelToProjectDocument(sailor.model);
const sAnims = Object.values(sDoc.animations);
assert.deepEqual(sAnims.map((c) => c.name).sort(), [...NPC_CLIPS].sort());
const orphan = {
  ...sDoc,
  animations: { ...sDoc.animations, o: { ...sAnims[0]!, id: 'o', name: 'orphan' } },
};
const sBat = bakeModelCrowdBat(orphan, undefined, { requiredClips: NPC_CLIPS })!;
assert.deepEqual(Object.keys(sBat.metadata.clips).sort(), [...NPC_CLIPS].sort());
assert.ok(Object.values(sBat.metadata.clips).every((c) => c.loop === 'loop'));
const noWork = sAnims.filter((c) => c.name !== 'work').map((c) => [c.id, c] as const);
const deadWork = sAnims.map((c) => [c.id, c.name === 'work' ? { ...c, channels: {} } : c] as const);
for (const anims of [noWork, deadWork])
  assert.throws(
    () =>
      bakeModelCrowdBat({ ...sDoc, animations: Object.fromEntries(anims) }, undefined, {
        requiredClips: NPC_CLIPS,
      }),
    (err: unknown) =>
      err instanceof ProjectExportError &&
      /port_sailor/.test(err.message) &&
      /work/.test(err.message),
  );
const gBat = bakeModelCrowdBat(compiledModelToProjectDocument(gull.model))!;
assert.deepEqual(Object.keys(gBat.metadata.clips).sort(), ['flap', 'glide']);

console.log('worldlife tests ok');
