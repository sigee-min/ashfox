import assert from 'node:assert/strict';
import fs from 'node:fs';
import { evaluateStructureQuality as evalA } from '../../src/audit/structure/evaluate';
import { canonicalJsonString as j } from '../../src/canonicalJson';
import { compileDirectoryWorkspace as cw } from '../../src/compiler/directory/compileWorld';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { resolvePropBundle as rb } from '../../src/export/targets/gltf/world/propBundle';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';
import { actorFiles, streetConfig, streetModels } from '../support/streetModels';

const std = loadStdLibsCached();
const [mb, ramp] = ['modern_bollard', '(#a8820f, #e0b21c, #f5d867)'];
const bld = (h = 1.6, r = ramp) =>
  std.get(`std/asset/street/${mb}`)!.replace('height = 1.6u;', `height = ${h}u;`).replace(ramp, r);
const f = (path: string, source: string) => ({ path, source });
const wf = (s: string) => f('assets/worlds/p.ashfox', s);
const pk = (n: string, r: string, e: string, m: string[] = []) =>
  `{"name":"${n}","root":"assets/${r}","manifest":{"format":"ashfox-package","version":1,"dependencies":[],"modules":[${m.map((id) => `{"subpath":"./${id}","path":"${id}.ashfox"}`)}],"entries":[${e ? `{"name":"${e}","path":"${e}.ashfox"}` : ''}]}}`;
const cf = (...ps: string[]) =>
  `{"format":"ashfox-workspace","version":1,"name":"fx","packages":[${ps}],"include":["assets/**/*.ashfox"],"ignore":[],"build":{"directory":"dist"},"exports":[]}`;
const ws = (body: string) =>
  `ashfox 1\nworld p {\nterrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }\nregion flat { landform = continent; at = (0, 0); radius = 48; elevation = 12; climate = temperate; blend = 0; }\n${body}\n}`;
const run = (c: string, fs_: ReturnType<typeof f>[], libs = std, cache = true) =>
  cw(c, fs_, evalA, cache, libs);
const okW = (r: ReturnType<typeof run>) => {
  assert.ok(r.ok, r.ok ? '' : r.diagnostics.map((d) => `${d.file}:${d.message}`).join('; '));
  return r.products.find((p) => p.kind === 'world')!.world;
};
const topY = (id: string, w: ReturnType<typeof okW>) => rb(id, w.models).bounds.max[1];
const swap = (k: string, s: string) => new Map(std).set(k, s);
const bFull = fs.readFileSync(require.resolve('../support/cbd_boulevard.ashfox'), 'utf8');
const md = streetModels(['flock_bird']);
const pp = ['casual', 'coat', 'suit'].map((n) => ({
  name: `npc_commuter_${n}`,
  path: `npc_commuter_${n}.ashfox`,
}));
const bCfg = JSON.stringify(streetConfig('cbd_boulevard', md.cfg, pp, []));
const bFs = (s: string) => [
  ...md.files,
  ...actorFiles(pp),
  f('assets/worlds/cbd_boulevard.ashfox', s),
];
const bNo = bFull.replace(/^\s*import "std\/asset\/street\/(?!urban_street_tree").*;\n/gm, '');
const bPart = bFull.replace(
  /^\s*import "std\/asset\/street\/(median|modern|bus|subway|traffic).*;\n/gm,
  '',
);
const poiBody = `poi l { asset = modern_streetlight; at = (0.5, 0.5); }\npoi b { asset = modern_bench; at = (4, 0.5); }\nscatter s { asset = ${mb}; biome = any; density = 0.25; min_spacing = 3; avoid = []; }`;

registerTest(
  waitForMeshoptEncoder().then(() => {
    const pCfg = cf(pk('w', 'worlds', 'p'));
    const pw = okW(run(pCfg, [wf(ws(poiBody))]));
    for (const id of ['modern_streetlight', 'modern_bench', mb]) assert.ok(topY(id, pw) > 0.5);
    const [rA, rN, rC, rP] = [bFull, bNo, bNo, bPart].map((s, i) =>
      run(bCfg, bFs(s), std, i < 2 || i > 2),
    );
    const [wA, wN, wP] = [rA, rN, rP].map(okW);
    assert.deepEqual([...wN.models!.keys()].sort(), [...wA.models!.keys()].sort());
    assert.ok(wN.models!.has('median_planter') && wP.models!.has('median_planter'));
    assert.equal(j(wN.worldState.nightLights), j(wA.worldState.nightLights));
    assert.ok(rN.ok && rC.ok && rN.sourceHash === rC.sourceHash && rN.buildKey === rC.buildKey);
    const mp = 'std/asset/street/median_planter';
    const mp2 = swap(mp, std.get(mp)!.replace('density = 1;', 'density = 2;'));
    const [rM, rMC] = [true, false].map((c) => run(bCfg, bFs(bNo), mp2, c));
    const [rT, rU] = ['std/model/prop/modern_urban', 'std/asset/furniture/oak_chair'].map((k) =>
      run(bCfg, bFs(bNo), swap(k, `${std.get(k)!}\n// x`)),
    );
    assert.ok(rM.ok && rMC.ok && rT.ok && rU.ok);
    assert.ok(rM.sourceHash !== rN.sourceHash && rM.buildKey !== rN.buildKey);
    assert.ok(rT.sourceHash !== rN.sourceHash && rT.buildKey !== rN.buildKey);
    assert.deepEqual([rM.sourceHash, rM.buildKey], [rMC.sourceHash, rMC.buildKey]);
    assert.equal(j(rb('median_planter', okW(rM).models)), j(rb('median_planter', okW(rMC).models)));
    assert.deepEqual([rU.sourceHash, rU.buildKey], [rN.sourceHash, rN.buildKey]);
    const bp = ws(`poi b { asset = ${mb}; at = (0.5, 0.5); }`);
    const m1 = f(`assets/models/${mb}.ashfox`, bld(9.6, '(#443322, #886644, #ccaa88)'));
    const m2 = f('assets/models/alt.ashfox', bld(17.6, '(#224466, #336699, #6699cc)'));
    const lCfg = cf(pk('w', 'worlds', 'p'), pk('m', 'models', '', [mb]));
    const eCfg = cf(pk('w', 'worlds', 'p'), pk('m', 'models', '', [mb, 'alt']));
    const expP = bp.replace('terrain', 'import "../models/alt.ashfox" as alt;\nterrain');
    assert.equal(topY(mb, okW(run(lCfg, [wf(bp), m1]))), 1.475);
    assert.equal(topY(mb, okW(run(eCfg, [wf(expP), m1, m2]))), 1.975);
    const bad = f(`library/std/asset/street/${mb}.ashfox`, `ashfox 1\nmodel ${mb} { bad`);
    const noLife = bFull.replace(/^\s*import "\.\.\/models\/.*;\n/gm, '');
    const cases: [string, ReturnType<typeof f>[], ReadonlyMap<string, string>, RegExp][] = [
      [eCfg, [wf(bp), m1, m2], std, /ambiguous/],
      [pCfg, [wf(bp)], swap('std/asset/street/dup', bld(9.6)), /ambiguous/],
      [pCfg, [wf(bp), bad], std, /modern_bollard/],
      [bCfg, bFs(noLife), std, /^world\.import:.*missing /],
      [pCfg, [wf(ws('poi b { asset = miss.x; at = (0.5, 0.5); }'))], std, /^world\.import:/],
    ];
    for (const [c, fs_, libs, re] of cases) {
      const r = run(c, fs_, libs);
      assert.ok(
        !r.ok && re.test(r.diagnostics.map((d) => `${d.code}:${d.file}:${d.message}`).join()),
      );
    }
  }),
);
