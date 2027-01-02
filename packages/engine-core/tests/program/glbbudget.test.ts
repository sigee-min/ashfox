import { Quaternion, Ray, Vector3 } from 'three';
import { channelTones } from '../../../library/sdk/spec/channels';
import vectors from '../../../library/sdk/spec/channels.vectors.json';
import { bipedSource, compileActors } from '../support/actors';
import { decodePrimitive, parseGlb, readAccessor, type GlbDoc } from '../support/glb';
import assert from 'node:assert/strict';
import { testStructureCatalog } from '../support/look';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadStdLibsCached } from '../support/stdlibs';
import { registerTest } from '../support/pending';
import { exportModelProductToGlb, makeDirectoryConfig } from '../project/harness';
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
  compileModelGlbBytes,
  compiledModelToProjectDocument,
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
  evaluateGlbPerformance,
  structurePerformanceBudget,
} from '../../src/index';
import { validateProjectDocumentContract } from '../../src/validation/document/contract';
import { openCompiledModelProject } from '../../src/commands/workspace/open';
import { decodePbrPngMap } from '../../src/textures/textureRecipe/png';
const { cfg, files } = loadSlicedShowcaseWorkspace({
  models: ['clockwork_tram'],
});
const compile = (profile = 'prop', bone = 'body', slabs = '', charts = '') =>
  compileDirectoryWorkspace(
    cfg,
    files.map(({ path, source }) => ({
      path,
      source: source
        .replace('chart deck:', charts + 'chart deck:')
        .replace('bone root{', 'bone root{' + slabs)
        .replace(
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
const sample = ({
  tiers = [b.maxTriangles, Math.floor(b.maxTriangles * b.maxLod1Ratio), b.maxLod2Triangles],
  over = -1,
  images = 1,
  draws = 1,
  skinned = true,
  missing = false,
  farDraws = 1,
  mandatory = 0,
} = {}) =>
  encodeGlbContainer(
    {
      nodes: tiers
        .map((_, mesh) => ({
          mesh,
          ...(skinned ? { skin: 0 } : {}),
          extras: {
            ashfoxTier: mesh,
            ...(mandatory && {
              ashfoxMandatory: { triangles: mandatory, boxes: mandatory / 12 },
            }),
          },
        }))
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
const [tram] = sliceShowcaseWorkspaceCached({ models: ['clockwork_tram'] }).products;
assert.ok(tram?.kind === 'model' && tram.budget.kind === 'prop');
const heavy = sample({ tiers: [tram.budget.maxTriangles + 1, 1, 1], skinned: false });
assert.deepEqual(
  evaluateGlbPerformance(heavy, tram.budget).violations.map((v) => v.metric),
  ['triangles'],
);
assert.ok(evaluateGlbPerformance(heavy, structurePerformanceBudget(undefined)).passed);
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

// A tree with the orchard's shell: 302 + 60 % of the other 198 is 420. One more, or a false M, fails.
const crowned = (wood: number, claim = 302) =>
  encodeGlbContainer(
    {
      nodes: [152, 348, wood, 302, 60].map((_, mesh) => ({
        mesh,
        ...(mesh % 2 ? { extras: { ashfoxRole: 'leaf_block' } } : {}),
        ...(mesh % 2 ? {} : { children: mesh < 4 ? [mesh + 1] : [] }),
        ...(mesh === 0 && { extras: { ashfoxTier: 0 } }),
        ...(mesh === 4 && { extras: { ashfoxTier: 2 } }),
        ...(mesh === 2 && {
          extras: {
            ashfoxTier: 1,
            ashfoxMandatory: { triangles: claim, crown: true, reducible: 500 - claim },
          },
        }),
      })),
      meshes: [152, 348, wood, 302, 60].map((_, indices) => ({ primitives: [{ indices }] })),
      accessors: [152, 348, wood, 302, 60].map((n) => ({ count: n * 3 })),
    },
    png,
  );
const tree = structurePerformanceBudget('tree');
assert.equal(evaluateGlbPerformance(crowned(118), tree).budget.maxLod1Triangles, 420);
assert.ok(evaluateGlbPerformance(crowned(118), tree).passed);
for (const glb of [crowned(119), crowned(118, 303)])
  assert.deepEqual(
    evaluateGlbPerformance(glb, tree)
      .violations.map((v) => v.metric)
      .slice(0, 1),
    ['lod1Ratio'],
  );
// [near, mandatory, limit]: the ratio target, raised only to a proven cost, never above near.
for (const [near, mandatory, limit, budget = b] of [
  [250, 192, 192],
  [250, 24, 137],
  [48, 36, 36],
  [60, 36, 36],
  [72, 36, 39],
  [48, 96, 48],
  [48, 0, 48, tram.budget],
  [62, 0, 40, tram.budget],
] as const)
  for (const extra of [0, 1]) {
    const tiers = [near, limit + extra, 1];
    const report = evaluateGlbPerformance(sample({ tiers, mandatory }), budget);
    assert.equal(report.budget.maxLod1Triangles, limit);
    assert.equal(
      report.violations.some((v) => v.metric === 'lod1Ratio'),
      !!extra,
      `${near}/${mandatory}/${extra}`,
    );
  }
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

// Sixteen boxes that move apart are all required. An empty helper joint and studs within a
// pixel of a face, sharing the root's motion, add nothing.
const moving = Array.from({ length: 16 }, (_, i) => (i ? 'p' + i : 'root'));
const studs = ['.5u,.5u', '2.5u,.5u', '.5u,2.5u', '2.5u,2.5u'];
const joints = [...moving, ...studs.map((_, i) => 's' + i)];
const rigged = [...joints, 'helper'];
const box = (name: string, i: number, at: string, size: number) =>
  `cube ${name}{at=(${i * 8}${at});size=(${size}u,${size}u,${size}u);surface=sf.s${size};}`;
const [mannequin, creature] = compileActors({
  b: `ashfox 1 model b {
    settings{density=16;forward=north;profile=creature;budget_profile=rigged_large;}
    resource F:rig_contract{${rigged.map((id, i) => `joint ${id}{parent=${i ? 'root' : 'none'};role=${i ? 'prop' : 'root'};channels=rotation;}`).join('')}}
    skeleton B:F{${rigged.map((id) => `bind ${id}{parent_origin=(0,0,0);}`).join('')}} skeleton=B;
    surface C{material=opaque;texture atlas{background=bg;background_alpha=255;palette{bg=#101010;b=(#156979,#3CA4B1,#9ADBDA);}chart s4{layout=box;fill=b;}chart s1{layout=box;fill=b;}}}
    component Body{requires rig sk:F;requires surface sf:C;${joints.map((id) => `bind bone ${id} to sk.${id};`).join('')}
      geometry{${moving.map((id, i) => `bone ${id}{${box('main', i, 'u,0,0', 4)}}`).join('')}${studs.map((at, i) => `bone s${i}{cube main{at=(${at},-.25u);size=(1u,1u,1u);surface=sf.s1;}}`).join('')}}}
    use body:Body{sk=F;sf=C;}
    motion pose:F{purpose=action;duration=1s;fps=24;loop=hold_on_last_frame;rest_relative=true;${moving.map((id, i) => `track ${id}.rotation{key 0s=(0,0,0) linear;key 1s=(${i * 5 + 5}deg,0,0) linear;}`).join('')}} motions=[pose=pose];
  }`,
  c: bipedSource('BipedSkeleton', 'c'),
});
const small = sample({ tiers: [100, 40, 1] });
const { gltf, binChunk } = parseGlbContainer(small)!;
for (const [budget, kib] of [
  [creature!.budget, 384],
  [mannequin!.budget, 512],
  [tram.budget, 192],
] as const) {
  const limit = kib * 1024;
  for (const size of [limit - 4, limit, limit + 1]) {
    const bin = new Uint8Array(binChunk.length + Math.min(size, limit) - small.length);
    bin.set(binChunk);
    const glb = new Uint8Array(size);
    glb.set(encodeGlbContainer(gltf, bin));
    const report = evaluateGlbPerformance(glb, budget);
    assert.deepEqual(
      report.violations.map((v) => v.metric),
      size > limit ? ['glbBytes'] : [],
    );
  }
}
registerTest(
  exportModelProductToGlb(mannequin!).then(({ bytes }) => {
    const { metrics, budget, passed } = evaluateGlbPerformance(bytes, mannequin!.budget);
    assert.ok(passed);
    assert.deepEqual(budget.lod1Mandatory, { triangles: 192, boxes: 16 });
    assert.deepEqual([metrics.triangles, metrics.lod1Triangles], [240, 192]);
  }),
);

// Limb chains, joints split by '/'. A forearm reaching no endpoint of its own is mandatory, a
// refused merge gives way to the next, and a search ending above the limit (58) changes nothing.
for (const [joined, boxes, tier] of [
  ['0,0,0 8,8,8/8,4,3 4,2,2/12,4,3 4,2,2/16,3,2 4,4,4', 4, true],
  [
    '0,0,0 8,8,8|10,6,-1 2,3,1/8,3,3 3,2,2|8,0,3 3,3,2|8,0,1 4,3,2|8,-1,0 3,1,3|8,5,2 1,1,3|8,-2,0 2,1,2',
    3,
    true,
  ],
  ['0,0,0 8,8,8|9,6,4 2,1,1/8,3,3 2,2,2|8,3,1 2,4,2|8,-1,3 2,4,2|8,-3,3 1,2,1', 3, 58],
] as const) {
  const limb = joined.split('/');
  const chain = ['root', 'upper', 'fore', 'hand'].slice(0, limb.length);
  const cubes = limb.map((list, i) =>
    list.split('|').map((box, k) => ({
      chart: `c${i}_${k}`,
      box: box.split(' ').map((v) => v.split(',').join('u,') + 'u'),
    })),
  );
  const [figure] = compileActors({
    b: `ashfox 1 model b { settings{density=16;forward=north;profile=creature;}
      resource F:rig_contract{${chain.map((id, i) => `joint ${id}{parent=${chain[i - 1] ?? 'none'};role=${['root', 'upper_limb', 'lower_limb', 'end_limb'][i]};${i ? 'limb=arm;side=left;' : ''}channels=rotation;}`).join('')}}
      skeleton B:F{${chain.map((id, i) => `bind ${id}{parent_origin=(${['0,0,0', '8u,4u,4u', '4u,0,0', '4u,0,0'][i]});}`).join('')}} skeleton=B;
      surface C{material=opaque;texture atlas{background=bg;background_alpha=255;palette{bg=#101010;b=(#156979,#3CA4B1,#9ADBDA);}${cubes
        .flat()
        .map(({ chart }) => `chart ${chart}{layout=box;fill=b;}`)
        .join('')}}}
      component Body{requires rig sk:F;requires surface sf:C;${chain.map((id) => `bind bone ${id} to sk.${id};`).join('')}
        geometry{${chain.map((id, i) => `bone ${id}{${cubes[i]!.map(({ chart, box }) => `cube ${chart}{at=(${box[0]});size=(${box[1]});surface=sf.${chart};}`).join('')}}`).join('')}}}
      use body:Body{sk=F;sf=C;}
      motion pose:F{purpose=action;duration=1s;fps=24;loop=hold_on_last_frame;rest_relative=true;${chain
        .slice(1)
        .map((id) => `track ${id}.rotation{key 0s=(0,0,0) linear;key 1s=(0,0,20deg) linear;}`)
        .join('')}} motions=[pose=pose];
    }`,
  });
  registerTest(
    exportModelProductToGlb(figure!).then(({ bytes }) => {
      const { budget, metrics, passed } = evaluateGlbPerformance(bytes, figure!.budget);
      const found = [passed || metrics.lod1Triangles, budget.lod1Mandatory?.boxes];
      assert.deepEqual(found, [tier, boxes]);
    }),
  );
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
const actors = loadSlicedShowcaseWorkspace({
  models: ['gliding_ray', 'tideline_heron', 'climbing_gecko', 'orchard_automaton'],
});
const showcase = compileDirectoryWorkspace(actors.cfg, actors.files);
assert.ok(showcase.ok);
const people = compileActors({
  apothecary: loadStdLibsCached().get('std/asset/folk/melee/apothecary')!,
  lamplighter: loadStdLibsCached().get('std/asset/actor/lamplighter')!,
});
for (const model of [deck, ...showcase.products, ...people]) {
  assert.ok(model.kind === 'model');
  registerTest(
    exportModelProductToGlb(model, { exportOptions: { hooks: model.hooks } }).then(({ bytes }) => {
      const { doc, bin } = parseGlb(bytes);
      const { nodes } = doc;
      const ear = people.some((p) => p === model);
      if (ear || model.entry.entryName === 'orchard_automaton') {
        const node = nodes.find((n) => n.extras?.ashfoxTier === 1)!;
        // Look into the back of the right ear, just outside the skull.
        const ray = ear
          ? new Ray(new Vector3(4.2 / 16, 27.6 / 16, 2 / 16), new Vector3(0, 0, -1))
          : new Ray(new Vector3(-6.3 / 16, 0.4, -1), new Vector3(0, 0, 1));
        const depths = [];
        for (const j of doc.meshes[node.mesh!]!.primitives.keys()) {
          const { positions, indices } = decodePrimitive(doc, bin, node, j);
          const at = (i: number) => new Vector3().fromArray(positions, 3 * indices[i]!);
          for (let i = 0; i < indices.length; i += 3) {
            const hit = ray.intersectTriangle(at(i), at(i + 1), at(i + 2), true, new Vector3());
            if (hit) depths.push(Math.round(hit.z * 16));
          }
        }
        assert.deepEqual(depths, ear ? [1] : [-2]);
      }
      if (model === deck) assert.ok(nodes.some((n) => n.name === 'hitzone_deck'));
      assert.ok(nodes.some((n) => n.extras?.ashfoxTier === 2 && n.skin !== undefined));
      assert.ok(evaluateGlbPerformance(bytes, model.budget).passed, model.entry.entryName);
    }),
  );
}
for (const gap of [0, 2, 'rails', 'pegs', 'meander'] as const) {
  const rails = gap === 'rails';
  const count = { 0: 44, 2: 44, rails: 48, pegs: 66, meander: 66 }[gap];
  const slabs = Array.from({ length: count }, (_, i) => {
    // Two plates carry each other over a field of posts, most of them hidden.
    if (gap === 'pegs')
      return i < 64
        ? `cube peg${i}{at=(${(i % 8) * 6 - 24}u,40u,${(i >> 3) * 7 - 29}u);size=(3u,16u,3u);surface=finish.rail;}`
        : `cube plate${i}{at=(-32u,${i * 24 - 1504}u,-32u);size=(64u,8u,64u);surface=finish.rivet;}`;
    // One winding path between two beams. No join may close its openings.
    if (gap === 'meander')
      return i < 64
        ? `cube turn${i}{at=(0u,${i % 4 === 1 ? 54 : 40}u,${i * 4 - 128}u);size=(1u,${i % 2 ? 2 : 16}u,4u);surface=finish.${i % 2 ? 'rivet' : 'rail'};}`
        : `cube beam${i}{at=(0u,${i * 24 - 1500}u,-100u);size=(1u,1u,200u);surface=finish.beam;}`;
    if (!rails)
      return `cube slab${i}{at=(20u,${i * (4 + gap)}u,0);size=(12u,4u,20u);surface=finish.sill;}`;
    const x = i % 24 < 12 ? 6 : -7,
      y = i < 24 ? 7 : 17,
      z = (i % 12) * 2 - 12;
    const offset = (Math.sign(x) * (i % 2)) / 8;
    return `cube trim${i}{at=(${x + offset}u,${y}u,${z}u);size=(1u,1u,2u);surface=finish.rail;}
    cube stud${i}{at=(${x}u,${y + 1}u,${z}u);size=(1u,1u,1u);surface=finish.rivet;}`;
  }).join(' ');
  const result = compile(
    'prop',
    'body',
    slabs,
    ['rail', 'rivet', 'beam']
      .filter((chart) => slabs.includes(`finish.${chart}`))
      .map((chart) => `chart ${chart}{layout=box;fill=coat;}`)
      .join(''),
  );
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
  const [model] = result.products;
  assert.ok(model?.kind === 'model');
  const emit = () => exportModelProductToGlb(model);
  if (gap === 2 || gap === 'meander') registerTest(assert.rejects(emit, /LOD2.*requires.*512/));
  else
    registerTest(
      emit().then(({ bytes }) => {
        const { doc, bin } = parseGlb<GltfDocument & GlbDoc>(bytes);
        const tiers = [0, 1, 2].map((tier) => {
          const n = doc.nodes.find((n) => n.extras?.ashfoxTier === tier)!;
          const { joints, inverseBindMatrices } = doc.skins![n.skin!]!;
          const body = joints.findIndex((i) => doc.nodes[i]!.name === 'body');
          const bind = readAccessor(doc, bin, inverseBindMatrices!).subarray(16 * body);
          const posts = new Set<number>(),
            drivers = new Set<number>();
          for (const { indices, attributes } of doc.meshes[n.mesh!]!.primitives) {
            const ids = readAccessor(doc, bin, indices!);
            const weights = readAccessor(doc, bin, attributes.WEIGHTS_0!);
            const bones = readAccessor(doc, bin, attributes.JOINTS_0!);
            const pos = readAccessor(doc, bin, attributes.POSITION);
            const at = (j: number, k: number) =>
              Math.round(16 * (pos[3 * j + k]! * bind[k * 5]! + bind[12 + k]!));
            for (let i = 0; i < ids.length; i += 3) {
              const tri = ids.subarray(i, i + 3),
                j = ids[i]!;
              if (weights[4 * j]) drivers.add(joints[bones[4 * j]!]!);
              if (bones[4 * j] !== body) continue;
              // Each corner must bridge the sill and roof inside its own one-unit footprint.
              const x = Math.sign(at(j, 0)),
                z = Math.sign(at(j, 2));
              const ys = tri.map((v) => at(v, 1));
              if (rails && tier === 2) {
                // No wall may close the window or span its empty centre.
                const zs = tri.map((v) => at(v, 2));
                assert.ok(
                  Math.max(...ys) <= 8 ||
                    Math.min(...ys) >= 8 ||
                    Math.min(...zs) >= 4 ||
                    Math.max(...zs) <= 4,
                );
              }
              if (
                ys.includes(5) &&
                ys.includes(11) &&
                tri.every(
                  (v) =>
                    Math.abs(x * at(v, 0) - 5.5) === 0.5 && Math.abs(z * at(v, 2) - 9.5) === 0.5,
                )
              )
                posts.add(x * 2 + z);
            }
          }
          assert.equal(posts.size, 4, `LOD${tier} corner posts`);
          return drivers;
        });
        for (const tier of tiers.slice(1)) assert.deepEqual(tier, tiers[0]);
        const report = evaluateGlbPerformance(bytes, b);
        assert.ok(report.passed);
        assert.equal(report.metrics.lod2DrawCalls, 1);
        assert.ok(report.metrics.lod2Triangles <= 512);
      }),
    );
}
const front = (xyz: Vector3[], x: number, y: number) => {
  const ray = new Ray(new Vector3(x, y, -20), new Vector3(0, 0, 1));
  let z = Infinity;
  for (let i = 0; i < xyz.length; i += 3) {
    const hit = ray.intersectTriangle(xyz[i]!, xyz[i + 1]!, xyz[i + 2]!, false, new Vector3());
    if (hit) z = Math.min(z, hit.z);
  }
  return z;
};
const limbs = ['left_arm', 'right_arm', 'left_leg', 'right_leg'];
for (const row of [2, 4, 6, 'direct', 'leaf', 'lost', 'paint'] as const) {
  const count = typeof row === 'number' ? row : 0;
  const joints = count ? limbs : [...limbs, 'left_hand', 'right_hand'];
  const poses = [
    [0, 0, 0, 0, 0, 0],
    [23, -23, 23, -23, row === 'lost' ? 90 : 23, row === 'lost' ? 90 : -23],
    [110, 110, 0, 0, 0, 0],
  ];
  const tracks = joints.map(
    (b, i) =>
      `track ${b}.rotation {${poses.map((a, t) => `key ${t}s=(${a[i]}deg,0,0) linear;`).join(' ')}}`,
  );
  const motion = `motion pose : biped.BipedRig {purpose=action;duration=2s;fps=24;loop=hold_on_last_frame;rest_relative=true;${tracks.join(' ')}} motions=[pose=pose];`;
  const body = count
    ? bipedSource('BipedSkeleton', 'b', motion)
    : `ashfox 1 model b { import "std/model/rig/biped" as biped;
    settings { density=16; forward=north; profile = creature; } skeleton=biped.BipedSkeleton; ${motion} }`;
  const horns = [-4, 3, -2, 1, -6, 5]
    .slice(0, count)
    .map((x, i) => `cube horn${i}{at=(${x}u,32.4u,0);size=(1u,5u,1u);surface=sf.h;}`);
  const bones = new Map<string, string>();
  const rows = count ? ['head'] : ['head', 'chest', 'spine', 'pelvis', 'left_leg', 'right_leg'];
  // Half-unit gaps force positive reach. Each mirrored arm then fits one lateral plane.
  for (const [i, bone] of rows.entries()) {
    const parts = [...horns];
    for (let j = 0; j < (count ? 32 : 6); j++) {
      const at = count
        ? [(j % 8) - 4, 25 + Math.floor(j / 8) * 2, 4]
        : [j ? j - 3 : -3.5, 30 - i * 5, 6];
      parts.push(`cube stud${i}_${j}{at=(${at.join('u,')}u);size=(1u,1u,1u);surface=sf.s;}`);
    }
    bones.set(bone, parts.join(' '));
  }
  if (!count)
    for (const side of ['left', 'right']) {
      const x = side === 'left' ? -6 : 5;
      const block = (y: number) =>
        `cube ${side}${y}{at=(${x}u,${y}u,-1u);size=(1u,7u,2u);surface=sf.h;}`;
      bones.set(side + '_arm', block(15));
      bones.set(side + '_hand', row === 'direct' ? block(8) : `bone mount_${side}{${block(8)}}`);
    }
  const source =
    row === 'paint'
      ? bipedSource(
          'BipedSkeleton',
          'b',
          'import "std/model/motion/humanoid/lifecycle" as life; motions=[consume_item = life.biped_consume_item];',
        ).replace(
          'Haircut {',
          'Haircut {length = 7u; crop = 5u; part = -1u; sweep = -3.75u; drop = 2u;',
        )
      : body
          .replace('profile = creature;', 'profile = creature;budget_profile=rigged_medium;')
          .replace(
            'settings {',
            `
surface Crown { material=opaque;texture atlas {${
              loadStdLibsCached()
                .get('std/model/anatomy/expedition')!
                .match(/density[^{}]+?(?=background)/)![0]
            }background=bg;background_alpha=255;palette{bg=#101010;t=(#555555,#888888,#bbbbbb);}chart h {layout=box;fill=t;}chart s {layout=box;fill=t;}}}
component Crest {requires rig sk:biped.BipedRig;requires surface sf:Crown;${[...bones.keys()].map((b) => `bind bone ${b} to sk.${b};`).join(' ')}
geometry{${[...bones].map(([b, parts]) => `bone ${b}{${parts}}`).join(' ')}}}
use crest:Crest{sk=biped.BipedRig;sf=Crown;} settings {`,
          );
  const emit = exportModelProductToGlb(compileActors({ b: source })[0]!);
  if (row === 'lost') registerTest(assert.rejects(emit, /LOD2 .*_arm Z endpoint error .* at pose/));
  else if (count === 6) registerTest(assert.rejects(emit, /"b".*LOD2.*horn.*60/));
  else
    registerTest(
      emit.then(({ bytes }) => {
        const { doc, bin } = parseGlb(bytes);
        for (const angles of poses) {
          const pose = new Map(
            joints.map((name, i) => [
              name,
              new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), (angles[i]! * Math.PI) / 180),
            ]),
          );
          const tips = new Map<number, Vector3>();
          let paint = 0;
          for (const tier of [0, 1, 2]) {
            const n = doc.nodes.find((n) => n.extras?.ashfoxTier === tier)!;
            const xyz = doc.meshes[n.mesh!]!.primitives.flatMap((_, j) => {
              const { positions, indices } = decodePrimitive(doc, bin, n, j, pose);
              return Array.from(indices, (i) =>
                new Vector3().fromArray(positions, i * 3).multiplyScalar(16),
              );
            });
            if (row === 'paint') {
              if (!tier) paint = front(xyz, 1.5, 27);
              for (const x of [-2, 0, 2])
                assert.ok(tier === 2 || front(xyz, x, x ? 5 : 17) < Infinity);
              if (tier === 1) assert.ok(Math.abs(paint - front(xyz, 1.5, 27)) < 0.01);
              if (tier === 2)
                assert.ok(doc.meshes[n.mesh!]!.primitives[0]!.attributes.TEXCOORD_0 !== undefined);
              continue;
            }
            if (count === 4)
              for (const x of [-4, 3, -2, 1])
                assert.ok(xyz.some((p) => Math.abs(p.x - x) < 0.01 && p.y > 36));
            const raised = angles[0] === 110;
            for (const side of [-1, 1]) {
              if (!count) {
                const arm = xyz.filter((p) => side * p.x > 4);
                const reach = (v: Vector3) => Math.hypot(v.y - 22, v.z);
                if (!tier)
                  tips.set(
                    side,
                    arm.reduce((a, b) => (reach(a) > reach(b) ? a : b)),
                  );
                const tip = tips.get(side)!;
                assert.ok(arm.some((p) => Math.hypot(p.y - tip.y, p.z - tip.z) < 0.01));
                if (tier === 2) assert.equal(arm.length, 6);
                continue;
              }
              assert.ok(xyz.some((p) => side * p.x > 2 && p.y > 36));
              assert.ok(xyz.some((p) => side * p.x > 5 && (raised ? p.y > 24 : p.y < 19)));
              assert.ok(xyz.some((p) => side * p.x > 1 && p.y < (angles[2] ? 2 : 0.01)));
            }
            if (!count) continue;
            assert.ok(xyz.some((p) => p.y > 24 && p.z < -3));
            assert.ok(xyz.some((p) => p.y > 15 && p.y < 24 && Math.abs(p.x) < 5));
          }
        }
      }),
    );
}
const cases = ['flight', 'compact', 'overflow', 'lost', 'root', 'wing', 'tight', 'hinge', 'visor'];
for (const variant of [...cases, 'paws', 'tail', 'held', 'meter']) {
  const charts = [],
    rig = [],
    binds = [],
    links = [],
    parts = [],
    tracks = [];
  const yaw = new Vector3(0, 1, 0);
  const rotation = (a: number, axis = new Vector3(1, 0, 0)) =>
    new Quaternion().setFromAxisAngle(axis, (a * Math.PI) / 180);
  const pose = new Map<string, Quaternion>();
  const meter = variant === 'meter';
  const instrument = [
    ['root', 'none', -24, 0, -8, 48, 32, 16],
    ['arm', 'root', -3, 32, -3, 6, 16, 6],
    ['tip', 'arm', -6, 48, -3, 12, 4, 6],
  ] as const;
  const tailed = variant === 'tail';
  const paws = variant === 'paws';
  const middle = ['root', 'wing', 'tight', 'hinge', 'visor'].includes(variant);
  const driver = variant === 'root' ? 'root' : 'wing';
  const separate = driver === 'wing';
  const hinge = variant === 'hinge';
  const visor = variant === 'visor';
  const panel = [
    ['root', 'none', -8, 0, -4, 8, 12, 10],
    ['wing', 'root', 4, 4, 0, 6, 24, 4],
    ['link', 'wing', 0, 6, 0, 4, 2, 4],
    ['beam', 'wing', -4, 28, 0, 40, 6, 4],
    ['rim', 'wing', 30, 10, 0, 6, 18, 4],
    ['rail', 'wing', 10, 10, 0, 20, 6, 4],
    ['step', 'wing', 15, 34, 0, 15, 4, 4],
    ...(visor
      ? ([
          ['head', 'wing', 10, 38, 0, 12, 9, 6],
          ['mask', 'wing', 10, 40, -1, 12, 4, 1],
          ['brow', 'wing', 10, 44, -2, 12, 2, 2],
          ['eyeL', 'wing', 12, 41, -2, 2, 2, 1],
          ['eyeR', 'wing', 18, 41, -2, 2, 2, 1],
        ] as const)
      : []),
    ['float', 'wing', 44, 20, 0, 4, 8, 4],
    ...Array.from(
      { length: 10 },
      (_, i) => ['pin' + i, 'wing', i * 3, 28, 4, 3, 6, i ? 2 : 3] as const,
    ),
  ] as const;
  const slabs = [
    ...(separate
      ? ([
          ['root', 'none', -6, 0, 0, 6, 8, 10],
          ['pin', 'wing', 1, 5, -2, 2, 2, 2],
        ] as const)
      : []),
    [driver, separate ? 'root' : 'none', 0, 0, 0, 32, 24, 12],
    ['plate', driver, 8, 10, 12, 8, 10, 4],
    ['tip', driver, 14, 4, 11.9, 2, 6, 4],
    ['front', driver, 1, 11, -5, 5, 5, 5],
    ...[7, 13, 19, 25].map(
      (x) =>
        ['stud' + x, driver, x, variant === 'tight' && x === 7 ? 19 : 11, -4, 5, 5, 4] as const,
    ),
  ] as const;
  const tailRows = Array.from(
    { length: tailed ? 5 : 0 },
    (_, i) => ['tail' + i, i ? 'tail' + (i - 1) : 'root', -2, 94, 16 + i * 16, 4, 4, 16] as const,
  );
  const hand = tailed ? 0 : 84;
  const held = variant === 'held';
  const sampleRows = meter ? instrument : hinge || visor ? panel : middle ? slabs : undefined;
  for (const s of sampleRows ? [0] : [0, -1, 1]) {
    const rows = s
      ? ([
          ['arm', 'root', 24, 125, -10, 20, 35, 20, 35],
          ['elbow', 'arm', 24, hand + 16, -10, 20, 109 - hand, 20],
          ['hand', held || !hand ? 'elbow' : 'arm', 24, hand, -10, 20, 16, 20],
          ...(held
            ? ([
                ['staff', 'hand', 42, 66, -12, 6, 100, 6],
                s === 1
                  ? (['panel', 'staff', 48, 100, -12, 42, 64, 4] as const)
                  : (['mallet', 'staff', 38, 145, -48, 18, 20, 60] as const),
              ] as const)
            : []),
          ['leg', 'root', 4, 48, -12, 20, 40, 24, 15],
          ['shin', 'leg', 4, 14, -12, 20, 34, 24],
          paws
            ? (['foot', 'leg', 3, 0, -15, 22, 16, 28] as const)
            : (['foot', 'leg', 4, 0, -12, 20, 14, 24] as const),
          ['wing', 'root', 16, 118, 16, 42, 64, 8, 18],
          ['fan', 'wing', 58, 118, 16, 36, 64, 8],
          ['tip', 'wing', 94, 118, 16, 32, 64, paws ? 1 : 8, paws ? 28 : 0],
          ['horn', 'head', 10, 202, -6, 10, 22, 12],
        ] as const)
      : sampleRows
        ? sampleRows
        : ([
            ['root', 'none', -24, 88, -16, 48, 32, 32],
            ['torso', 'root', tailed ? -40 : -24, 120, -16, tailed ? 80 : 48, tailed ? 4 : 42, 32],
            ['collar', 'root', -16, tailed ? 124 : 162, -12, 32, tailed ? 46 : 8, 24],
            ['head', 'root', -20, 170, -18, 40, 32, 36],
            ...tailRows,
          ] as const);
    for (const [name, base, left, y, z, w, h, d, pitch = 0] of rows) {
      const side = s < 0 ? 'L' : s ? 'R' : '';
      if (held && ['wing', 'fan', 'tip', 'horn'].includes(name)) continue;
      const id = name + side,
        parent =
          base + (['arm', 'elbow', 'hand', 'staff', 'wing', 'leg'].includes(base) ? side : '');
      const x = s < 0 ? -left - w : left;
      const tail = name.startsWith('tail');
      const turn = name === 'panel' || id === 'staffL' || ((!hand || held) && name === 'elbow');
      const role = ['head', 'root'].includes(id) ? id : id === 'torso' ? 'spine' : 'prop';
      const angle =
        middle && id === driver ? -12 : variant === 'lost' && id === 'torso' ? 45 : s * pitch;
      const ink = id === 'mask' ? 'dark' : id.startsWith('eye') ? 'g' : undefined;
      charts.push(
        `chart c${id}{layout=box;fill=${ink ? ink + ';' : 'b;pattern gradient{to=g;axis=y;soft=0.2;}'}}`,
      );
      rig.push(
        `joint ${id}{parent=${parent};role=${tail || name === 'panel' ? 'tail' : turn && name === 'elbow' ? 'lower_limb' : role};channels=${meter && id === 'arm' ? 'scale' : 'rotation'};}`,
      );
      const tip = paws && name === 'tip';
      const origin = tail
        ? id === 'tail0'
          ? '96u,16u'
          : '0,16u'
        : tip
          ? '0,16.875u'
          : `${!middle && angle ? y + h : 0}u,0`;
      const pivot = turn
        ? name === 'elbow'
          ? `${s * 34}u,-35u,0`
          : name === 'panel'
            ? '14u,39u,-10u'
            : '-11u,-30u,-9u'
        : '0,' + origin;
      binds.push(`bind ${id}{parent_origin=(${meter && id === 'arm' ? '0,32u,0' : pivot});}`);
      if (turn) {
        tracks.push(
          `track ${id}.rotation{key 0s=(0,${-s * 35}deg,0) linear;key 1s=(0,${s * 35}deg,0) linear;}`,
        );
      }
      links.push(`bind bone ${id} to sk.${id};`);
      const gap = variant === 'compact' && name === 'arm' ? 0.05 : 0;
      const fringe = variant === 'overflow' && name === 'arm';
      const studs = Array.from(
        { length: middle || tail || turn || (meter && id !== 'root') ? 0 : fringe ? 9 : 4 },
        (_, i) =>
          `cube pin${i}{at=(${fringe ? s * (i + 1) * 2 : x + i * 2 + (tip ? 1 : 0)}u,${y + 3}u,${fringe ? -17 : tip ? z + 0.75 : z > 0 ? z + d : z - 1 - (i ? 0 : gap)}u);size=(1u,1u,1u);surface=sf.gold;}`,
      );
      parts.push(
        `bone ${id}{cube main{at=(${x}u,${y}u,${z}u);size=(${w}u,${h}u,${d}u);surface=sf.c${id};}${studs.join(' ')}}`,
      );
      if (tailed && id === 'torso')
        tracks.push('track torso.rotation{key 0s=(0,15deg,0) linear;key 1s=(0,0,0) linear;}');
      if (tail)
        tracks.push(
          `track ${id}.rotation{key 0s=(0,0,0) linear;key 0.28s=(0,${name === 'tail1' ? 42 : 1}deg,0) linear;}`,
        );
      if (!angle) continue;
      tracks.push(`track ${id}.rotation{key 0s=(0,0,0) linear;key 1s=(${angle}deg,0,0) linear;}`);
      pose.set(id, rotation(angle));
    }
  }
  if (variant === 'meter')
    tracks.push(
      'track arm.scale{key 0s=(0.5,0.5,0.5) linear;key 0.25s=(1,1,1) linear;key 0.5s=(0.5,0.5,0.5) linear;key 1s=(1,1,1) linear;}',
    );
  const source = `ashfox 1 model b {
    settings{density=16;forward=north;profile=${meter ? 'prop' : 'creature;budget_profile=' + (middle || paws || held ? 'rigged_medium' : 'rigged_large')};}
    resource Frame:rig_contract{${rig.join(' ')}}
    skeleton Bones:Frame{${binds.join(' ')}} skeleton=Bones;
    surface Coat{material=opaque;texture atlas{background=bg;background_alpha=255;palette{bg=#101010;dark=(#070707,#101010,#191919);b=(#156979,#3CA4B1,#9ADBDA);g=(#B65F1B,#FFBB40,#FFE997);}${charts.join(' ')}${middle ? '' : 'chart gold{layout=box;fill=g;}'}}}
    component Body{requires rig sk:Frame;requires surface sf:Coat;${links.join(' ')}geometry{${parts.join(' ')}}}
    use body:Body{sk=Frame;sf=Coat;}
    motion pose:Frame{purpose=action;duration=1s;fps=24;loop=hold_on_last_frame;rest_relative=true;${tracks.join(' ')}} motions=[pose=pose];
  }`;
  const model = compileActors({ b: source })[0]!;
  // Source tracks require positive ratios. Exercise exact zero on the public GLB document API.
  const document = meter && compiledModelToProjectDocument(model.model, { sealBones: false });
  if (document) {
    document.animations = structuredClone(document.animations);
    const clip = Object.values(document.animations)[0]!;
    for (const key of Object.values(clip.channels)[0]!.keys)
      if (key.value[0] === 0.5) key.value = [0, 0, 0];
    registerTest(
      compileModelGlbBytes({ ...document, animations: {} }, { includeLods: true }).then((bytes) =>
        assert.ok(!parseGlb(bytes).doc.skins?.length),
      ),
    );
  }
  const emit = document
    ? compileModelGlbBytes(document, { includeLods: true }).then((bytes) => ({ bytes }))
    : exportModelProductToGlb(model);
  if (variant === 'overflow') registerTest(assert.rejects(emit, /LOD2 requires .*192/));
  else
    registerTest(
      emit.then(({ bytes }) => {
        const { doc, bin } = parseGlb(bytes);
        const { passed, metrics } = evaluateGlbPerformance(bytes, model.budget);
        assert.ok(passed);
        assert.equal(metrics.lod2DrawCalls, 1);
        const points = (tier: number) => {
          const n = doc.nodes.find((n) => n.extras?.ashfoxTier === tier)!;
          const { positions, indices } = decodePrimitive(doc, bin, n, 0, pose);
          return Array.from(indices, (i) =>
            new Vector3().fromArray(positions, i * 3).multiplyScalar(16),
          );
        };
        if (meter) {
          const clip = doc.animations![0]!;
          const { target, sampler } = clip.channels.find((c) => c.target.path === 'scale')!;
          const { input, output } = clip.samplers[sampler]!;
          const times = readAccessor(doc, bin, input),
            scales = readAccessor(doc, bin, output);
          assert.equal(doc.nodes[target.node]!.name, 'arm');
          for (const time of [0, 0.25, 0.5, 1]) {
            const start = times.indexOf(time) * 3;
            Object.assign(doc.nodes[target.node]!, { scale: scales.slice(start, start + 3) });
            for (const tier of [0, 1, 2]) {
              const xyz = points(tier);
              const heights = xyz.map((p) => Math.round(p.y)).filter((y) => y >= 32);
              const expected = time === 0 || time === 0.5 ? [32] : [32, 48, 52];
              assert.deepEqual(new Set(heights), new Set(expected), `LOD${tier} at ${time}`);
              assert.equal(Math.round(Math.max(...xyz.map((p) => p.x))), 24);
            }
          }
          return;
        }
        if (visor) {
          pose.clear();
          for (const tier of [0, 1])
            for (const x of [13, 16, 19])
              assert.ok(
                Math.abs(front(points(tier), x, 42) + (x === 16 ? 1 : 2)) < 0.01,
                `tier ${tier} at ${x}`,
              );
          return;
        }
        if (hinge) {
          assert.ok(metrics.lod2Triangles <= 60);
          for (const pitch of [0, -12]) {
            pose.set(driver, rotation(pitch));
            for (const tier of [0, 1, 2]) {
              const vertices = points(tier).map((v) => v.applyQuaternion(rotation(-pitch)));
              const solid = (x: number, y: number) => Number.isFinite(front(vertices, x, y));
              assert.ok(solid(2, 7) && solid(6, 7) && solid(20, 36) && solid(46, 23));
              assert.ok(!solid(20, 20) && !solid(6, 36) && !solid(40, 23));
            }
          }
          return;
        }
        if (middle) {
          assert.deepEqual(
            [metrics.triangles, metrics.lod1Triangles, metrics.lod2Triangles],
            separate ? [120, 60, variant === 'tight' ? 34 : 32] : [96, 48, 24],
          );
          const support = new Vector3(separate ? -6 : 0, 0, 0);
          for (const pitch of [0, -6, -12]) {
            pose.set(driver, rotation(pitch));
            const tip = new Vector3(14, 4, 15.9).applyQuaternion(rotation(pitch));
            for (const xyz of [points(0), points(1)]) {
              assert.ok(xyz.some((p) => p.distanceTo(tip) < 0.01));
              assert.ok(xyz.some((p) => p.distanceTo(support) < 0.01));
            }
          }
          return;
        }
        if (paws) {
          pose.clear();
          const feet = points(2);
          for (const side of [-1, 1])
            assert.ok(feet.some((p) => p.x * side > 24 && p.y < 1 && p.z <= -14));
          pose.set('wingR', rotation(18));
          for (const pitch of [0, 14, 28]) {
            pose.set('tipR', rotation(pitch));
            const near = points(0),
              proxy = points(2);
            const outer = near.filter((p) => p.x > 125);
            assert.ok(outer.length);
            for (const point of outer) assert.ok(proxy.some((p) => p.distanceTo(point) < 1));
          }
          return;
        }
        if (tailed || variant === 'lost') {
          if (tailed) {
            pose.clear();
            const feet = points(2);
            for (const side of [-1, 1]) assert.ok(feet.some((p) => p.x * side > 40 && p.y < 0.01));
            pose.set('tail1', rotation(30, yaw));
            const tip = (tier: number) => Math.max(...points(tier).map((p) => p.z));
            assert.ok(tip(0) - tip(2) < 1);
            pose.set('torso', rotation(15, yaw));
          }
          const corner = tailed ? new Vector3(40, 120, 16) : new Vector3(-24, -42, 16);
          corner.applyQuaternion(pose.get('torso')!);
          if (!tailed) corner.y += 162;
          for (const tier of [0, 2])
            assert.ok(points(tier).some((p) => p.distanceTo(corner) < 0.01));
          return;
        }
        if (held) {
          pose.clear();
          for (const side of [-1, 1]) {
            const opening = rotation(-35 * side, yaw);
            pose.set(side === 1 ? 'elbowR' : 'elbowL', opening);
            pose.set(side === 1 ? 'panelR' : 'staffL', opening);
            const end = (tier: number) => Math.max(...points(tier).map((p) => p.x * side));
            const near = end(0);
            assert.ok(near > 50 && near - end(2) < 1);
          }
          return;
        }
        assert.equal(metrics.lod2Triangles, 60);
        for (const tier of [0, 1, 2]) {
          const xyz = points(tier);
          for (const s of [-1, 1]) {
            for (const [x, y, z, pivot, a] of [
              [44, 84, 10, 160, 35],
              [24, 0, 12, 88, 15],
              [126, 118, 16, 182, 18],
              [20, 224, 6, 0, 0],
            ] as const) {
              const p = new Vector3(x * s, y - pivot, z).applyQuaternion(rotation(s * a));
              p.y += pivot;
              assert.ok(xyz.some((v) => v.distanceTo(p) < 0.01));
            }
          }
        }
      }),
    );
}
console.log('glb budget gate tests ok');

// A component's volumes are placed once per use, in bone-local bounds under the posed bone.
const zone = (id: string, x: number, bone: string) =>
  `volume ${id}:std.hitbox{bone=${bone};from=(${x}u,4u,-4u);to=(${x + 3}u,8u,-1u);damage_mult=2;}`;
const pair = (bone: string) => zone('left', -4, bone) + zone('right', 1, bone);
const cube = 'cube c{at=(-4u,0u,-4u);size=(8u,8u,8u);surface=sf.s;}';
const socket = (id: string, x: number, axes: string) =>
  `socket ${id}:M{joint=root;capacity=one;frame{at=(${x}u,16u,0);${axes}}}`;
const upright = 'x_axis=(1,0,0);y_axis=(0,1,0);z_axis=(0,0,1);';
const parts = (box = pair('root'), extra = '') => `ashfox 1 module body{
 export resource M:socket_contract{}
 export resource R:rig_contract{joint root{parent=none;role=root;channels=rotation;}${socket('a', -16, upright)}${socket('b', 16, 'x_axis=(0,0,-1);y_axis=(0,1,0);z_axis=(1,0,0);')}}
 export skeleton S:R{bind root{parent_origin=(0,0,0);}}
 export surface C{material=opaque;texture atlas{background=bg;background_alpha=255;palette{bg=#101010;b=(#156979,#3CA4B1,#9ADBDA);}chart s{layout=box;fill=b;}}}
 export component Box{requires rig sk:R;requires surface sf:C;bind bone root to sk.root;geometry{bone root{${cube}}}${box}}
 export component Pod{requires socket plug:M;requires surface sf:C;bind socket plug to bone pod{frame{at=(0,0,0);${upright}}}geometry{bone pod{${cube}}}${pair('pod')}}
 ${extra}}`;
const solo = 'use box:body.Box{sk=body.R;sf=body.C;}';
const pods =
  'use a:body.Pod{sf=body.C;}use b:body.Pod{sf=body.C;}connect skeleton.a->a.plug;connect skeleton.b->b.plug;';
const prop = (name: string, body: string) =>
  `ashfox 1 model ${name}{import "demo/body" as body;settings{density=16;forward=north;profile=prop;}skeleton=body.S;${body}}`;
const demo = (models: Record<string, string>, module = parts(), lonely = '') => {
  const names = Object.keys(models);
  const extra = lonely ? [{ subpath: './lonely', path: 'module/lonely.ashfox' }] : [];
  return compileDirectoryWorkspace(
    makeDirectoryConfig({
      name: 'demo',
      packageName: 'demo',
      entries: names.map((name) => ({ name, path: 'models/' + name + '.ashfox' })),
      modules: [{ subpath: './body', path: 'module/body.ashfox' }, ...extra],
    }),
    [
      ...names.map((n) => ({ path: `assets/models/${n}.ashfox`, source: prop(n, models[n]!) })),
      { path: 'assets/module/body.ashfox', source: module },
      ...(lonely ? [{ path: 'assets/module/lonely.ashfox', source: lonely }] : []),
    ],
  );
};
const zonesOf = (models: Record<string, string>, module = parts()) => {
  const result = demo(models, module);
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
  return result.products.map((p) => {
    assert.ok(p.kind === 'model');
    return { product: p, zones: p.hooks?.colliders?.hitzones ?? [] };
  });
};
const shape = (zones: readonly object[]) => zones.map((z) => ({ ...z, id: 0, tag: 0 }));
const single = zonesOf({ control: solo + pair('root') }, parts(''))[0]!.zones;
for (const { zones } of zonesOf({ red: solo, green: solo, blue: solo })) {
  assert.equal(zones.map((z) => z.id).join(), 'box/left,box/right');
  assert.deepEqual(shape(zones), shape(single));
  // (0, 6u, -2u) is inside the cube and outside both boxes.
  const gap = [0, 6 / 16, -2 / 16];
  assert.ok(!zones.some((z) => gap.every((v, i) => Math.abs(v - z.center[i]!) <= z.size![i]! / 2)));
}
const [podded] = zonesOf({ pods });
assert.equal(
  podded!.zones.map((z) => z.id + ':' + z.bone).join(),
  'a/left:a/pod,a/right:a/pod,b/left:b/pod,b/right:b/pod',
);
registerTest(
  exportModelProductToGlb(podded!.product, { exportOptions: podded!.product }).then(({ bytes }) => {
    const { nodes } = parseGlb(bytes).doc;
    for (const [i, z] of podded!.zones.entries()) {
      const at = nodes.findIndex((n) => n.name === 'hitzone_' + z.id);
      const bone = nodes.find((n) => n.children?.includes(at))!;
      // The turn lives on the bone; the box keeps the authored bone-local centre (1e-4 m).
      assert.deepEqual([bone.name, !!bone.rotation?.[1]], [z.bone, i > 1]);
      const off = nodes[at]!.translation!.map((v, k) => Math.abs(v - single[i % 2]!.center[k]!));
      assert.ok(Math.max(...off) < 2e-4);
    }
  }),
);
const twice: Record<string, string> = { a: solo + pair('root'), b: solo + pair('root') };
const free = (unit: string) =>
  `volume free:std.hitbox{from=(0${unit},0${unit},0${unit});to=(1${unit},1${unit},1${unit});}`;
for (const [code, count, module, lonely, models = { red: solo } as Record<string, string>] of [
  ['hooks.unbound-volume', 1, parts(pair('root'), free('u'))],
  ['hooks.unbound-volume', 1, parts(pair('root'), free(''))],
  ['hooks.unbound-volume', 1, parts(), `ashfox 1 module lonely{${free('u')}}`],
  ['hooks.unknown-parent', 1, parts(zone('left', -4, 'tail'))],
  ['hooks.invalid-unit', 2, parts(zone('left', -4, 'root').replace(/(\d)u/g, '$1px'))],
  ['hooks.duplicate-id', 1, parts(pair('root') + zone('left', 1, 'root'))],
  ['modular.duplicate-boilerplate', 4, parts(''), '', twice],
] as const) {
  const result = demo(models, module, lonely);
  assert.ok(!result.ok, code);
  const found = result.diagnostics.filter((d) => d.code === code && d.location);
  assert.equal(found.length, count, JSON.stringify(result.diagnostics));
}

// The Rust law reads the same vectors.
for (const { from, to, tones } of vectors) assert.deepEqual(channelTones(from, to), tones);

// Two channels with one default colour stay two, in the atlas index and on far-tier corners.
const [tinted] = compileActors({
  tinted: `ashfox 1 model tinted{settings{density=16;forward=north;profile=prop;} resource F:rig_contract{joint root{parent=none;role=root;channels=rotation;}} skeleton B:F{bind root{parent_origin=(0,0,0);}} skeleton=B; surface C{material=opaque;texture atlas{background=a;background_alpha=255;palette{a=#101010;shirt=channel((#803018,#c94f2a,#e89070));trim=channel((#803018,#c94f2a,#e89070));}chart s{layout=box;fill=shirt;}chart t{layout=box;fill=trim;}}} component P{requires rig sk:F;requires surface sf:C;bind bone root to sk.root;geometry{bone root{cube s{at=(0,0,0);size=(8u,8u,8u);surface=sf.s;}cube t{at=(8u,0,0);size=(8u,8u,8u);surface=sf.t;}}}} use p:P{sk=F;sf=C;}}`,
});
registerTest(
  exportModelProductToGlb(tinted!).then(async ({ bytes }) => {
    assert.deepEqual((await exportModelProductToGlb(tinted!)).bytes, bytes);
    const { doc, bin } = parseGlb<Required<GltfDocument>>(bytes);
    const { channels } = doc.extras!.ashfox!.channels!;
    const pixels = (texture: number) => {
      const image = doc.images[doc.textures[texture]!.source!]!;
      assert.ok('bufferView' in image);
      const view = doc.bufferViews[image.bufferView]!;
      const start = bin.byteOffset + (view.byteOffset ?? 0);
      return decodePbrPngMap(new Uint8Array(bin.buffer, start, view.byteLength)).rgba;
    };
    const material = doc.materials.find((m) => m.extras?.ashfoxChannels)!;
    const index = pixels(material.extras!.ashfoxChannels!.index);
    const atlas = pixels(material.pbrMetallicRoughness.baseColorTexture!.index);
    const painted = new Set<number>();
    for (let at = 0; at < index.length; at += 4) {
      const entry = index[at]!;
      if (!entry) continue;
      painted.add(entry);
      const hex = channels[Math.floor((entry - 1) / 5)]!.tones[(entry - 1) % 5]!;
      const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
      assert.deepEqual([atlas.at(at), atlas.at(at + 1), atlas.at(at + 2)], rgb);
    }
    assert.deepEqual([...painted].sort(), [3, 8]);
    const far = doc.meshes.find((m) => String(m.name).endsWith('_lod2'))!.primitives[0]!;
    const entries = readAccessor(
      doc as unknown as GlbDoc,
      bin,
      far.attributes._ASHFOX_ENTRY!,
      new Map(),
    );
    assert.deepEqual([...new Set(entries.filter((_, i) => i % 4 === 0))].sort(), [3, 8]);
  }),
);

// A hand-made document cannot paint an undeclared channel or a sixth tone.
const opened = openCompiledModelProject(tinted!, {
  id: 'tinted',
  revision: 'r1',
  createdAt: '2026-01-01T00:00:00.000Z',
});
assert.ok(opened.ok);
const forged = structuredClone(opened.project.document);
assert.ok(validateProjectDocumentContract(forged, () => {}));
Object.values(forged.textures)
  .flatMap((t) => t.raster?.canvasDetails ?? [])
  .forEach((d) => d.paint && Object.assign(d, { paint: { channel: 'hat', tone: 9 } }));
assert.equal(
  validateProjectDocumentContract(forged, () => {}),
  false,
);
