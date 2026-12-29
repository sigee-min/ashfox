import assert from 'node:assert/strict';
import { testStructureCatalog } from '../support/look';
import { compileDirectoryWorkspace } from '../support/camera';
import { compileActors } from '../support/actors';
import { loadStdLibsCached } from '../support/stdlibs';
import { registerTest } from '../support/pending';
import { exportModelProductToGlb } from '../project/harness';
import {
  parseGlbContainer,
  type GltfDocument,
  encodeAtlasPng,
  encodeGlbContainer,
} from '../../src/exports/atlas';
import {
  loadSlicedShowcaseWorkspace,
  sliceShowcaseWorkspaceCached,
} from '../support/showcasecache';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
  evaluateGlbPerformance,
  structurePerformanceBudget,
} from '../../src/index';
// The same GLB exceeds the prop budget but fits the structure budget.
const [hall] = sliceShowcaseWorkspaceCached({
  structures: ['kiln_hall'],
}).products;
assert.ok(hall && hall.kind === 'structure');
const heavy = buildStructureGlbBytes(hall.structure);
const [tram] = sliceShowcaseWorkspaceCached({ models: ['clockwork_tram'] }).products;
assert.ok(tram?.kind === 'model');
assert.equal(evaluateGlbPerformance(heavy, tram.budget).passed, false);
assert.equal(
  evaluateGlbPerformance(heavy, structurePerformanceBudget(hall.structure.grid.auditProfile))
    .passed,
  true,
);

const { cfg, files } = loadSlicedShowcaseWorkspace({
  models: ['clockwork_tram'],
});
const compile = (profile = 'prop', bone = 'body') =>
  compileDirectoryWorkspace(
    cfg,
    files.map(({ path, source }) => ({
      path,
      source: source.replace(
        'settings { density = 16; forward = north; profile = prop; crowd = true; }',
        `volume deck : std.hitbox { bone=${bone};from=(-6u,0u,-11u);to=(6u,1u,11u);damage_mult=1;}
settings {density=16;forward=north;profile=${profile};budget_profile=vehicle;}`,
      ),
    })),
  );
assert.equal(compile('creature').ok, false);
assert.equal(compile('prop', 'missing').ok, false);
const built = compile();
assert.ok(built.ok, JSON.stringify(built.ok ? [] : built.diagnostics));
const [deck] = built.products;
assert.ok(deck?.kind === 'model' && deck.budget.kind === 'vehicle');
assert.equal(deck.hooks?.colliders?.hitzones?.[0]?.id, 'deck');
const b = deck.budget;
const png = encodeAtlasPng(512, 512, new Uint8Array(512 * 512 * 4));
const tiers = [b.maxTriangles, Math.floor(b.maxTriangles * b.maxLod1Ratio), b.maxLod2Triangles];
const sample = ({
  over = -1,
  images = 1,
  draws = 1,
  skinned = true,
  missing = false,
  farDraws = 1,
} = {}) =>
  encodeGlbContainer(
    {
      nodes: tiers
        .map((_, mesh) => ({ mesh, ...(skinned ? { skin: 0 } : {}), extras: { ashfoxTier: mesh } }))
        .slice(0, missing ? 2 : 3),
      meshes: tiers.map((_, indices) => ({
        primitives: Array([draws, 1, farDraws][indices]!).fill({ indices }),
      })),
      accessors: tiers.map((n, i) => ({ count: (n + Number(i === over)) * 3 })),
      images: images ? Array(images).fill({ bufferView: 0 }) : [{ uri: 'lost.png' }],
      bufferViews: [{ byteLength: png.length }],
    },
    png,
  );
const valid = sample();
assert.ok(evaluateGlbPerformance(sample({ skinned: false }), b).passed);
const { passed, metrics } = evaluateGlbPerformance(valid, b);
assert.ok(passed);
for (const [metric, glb] of [
  ['triangles', sample({ over: 0 })],
  ['lod1Ratio', sample({ over: 1 })],
  ['lod2Triangles', sample({ over: 2 })],
  ['lod2Triangles', sample({ missing: true })],
  ['lod2DrawCalls', sample({ farDraws: 2 })],
  ['estimatedVramBytes', sample({ images: 80 })],
  ['unresolvedImages', sample({ images: 0 })],
  ['drawCalls', sample({ draws: 5 })],
  ['drawCalls', sample({ draws: 5, skinned: false })],
] as const)
  assert.ok(
    evaluateGlbPerformance(glb, b).violations.some((v) => v.metric === metric),
    metric,
  );
for (const [metric, limit] of [
  ['glbBytes', 'maxGlbBytes'],
  ['estimatedVramBytes', 'maxEstimatedVramBytes'],
] as const)
  for (const extra of [0, 1])
    assert.equal(
      evaluateGlbPerformance(valid, { ...b, [limit]: metrics[metric] - extra }).passed,
      !extra,
    );

for (const roof of [true, false]) {
  const file = 'shell.ashfox';
  const source = `ashfox 1
structure shell {
 size = (9b, 5b, 7b);
 palette { wall = stone_bricks; ${roof ? 'eave = spruce_slab(type = bottom); step = oak_stairs(facing = north);' : ''} }
 ${
   roof
     ? `
 box { from = (1b, 0b, 1b); to = (7b, 2b, 5b); block = wall; }
 box { from = (0b, 3b, 6b); to = (8b, 3b, 6b); block = eave; }
 box { from = (0b, 3b, 5b); to = (8b, 3b, 5b); block = step; }
 box { from = (0b, 4b, 4b); to = (8b, 4b, 4b); block = step; }`
     : [0, 2, 4, 6, 8]
         .map((x) => `box { from = (${x}b, 0b, 0b); to = (${x}b, 1b, 0b); block = wall; }`)
         .join('\n')
 }
}`;
  const product = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    {},
    (_o, s) => s,
  );
  const bytes = buildStructureGlbBytes(product);
  const report = evaluateGlbPerformance(
    bytes,
    structurePerformanceBudget(product.grid.auditProfile),
  );
  assert.deepEqual(
    report.violations.map((v) => v.metric),
    roof ? [] : ['lod1Ratio'],
  );
  if (roof) assert.deepEqual(buildStructureGlbBytes(product), bytes);
  else assert.match(report.violations[0]!.message, /exterior shell.*target/);
}

const horse = loadStdLibsCached().get('std/asset/creature/classic/bay_courser')!;
const empty = horse
  .replace(/locator rider [^}]*}/, '')
  .replace('connect harness.saddle_mount', 'connect skeleton.saddle');
for (const bay_courser of [horse, empty]) {
  const [product] = compileActors({ bay_courser });
  const { hooks, telemetry } = product!;
  registerTest(
    exportModelProductToGlb(product!, {
      exportOptions: { hooks, rigSockets: telemetry!.rigSockets, includeLods: false },
    }).then(({ bytes }) => {
      const { nodes } = parseGlbContainer<GltfDocument>(bytes)!.gltf;
      const tack = nodes.find((n) => n.extras?.ashfoxId === 'tack')!;
      for (const name of ['anchor_saddle', 'anchor_harness.saddle_mount']) {
        const matches = nodes.filter((n) => n.name === name);
        assert.equal(matches.length, 1);
        assert.ok(tack.children?.includes(nodes.indexOf(matches[0]!)));
      }
    }),
  );
}
registerTest(
  exportModelProductToGlb(deck, { exportOptions: { hooks: deck.hooks } }).then(({ bytes }) => {
    const { nodes } = parseGlbContainer<GltfDocument>(bytes)!.gltf;
    assert.ok(nodes.some((n) => n.name === 'hitzone_deck'));
    assert.ok(nodes.some((n) => n.extras?.ashfoxTier === 2 && n.skin !== undefined));
    assert.ok(evaluateGlbPerformance(bytes, b).passed);
  }),
);
console.log('glb budget gate tests ok');
