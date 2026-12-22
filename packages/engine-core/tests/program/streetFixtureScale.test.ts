import assert from 'node:assert/strict';
import * as fl from '../../src/compiler/world/fixtureLights';
import { placementWorldPoint } from '../../src/compiler/world/footprint';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { compileDirectoryWorkspace } from '../support/camera';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';

const std = loadStdLibsCached();
const stdFix = std.get('std/world/dressing/fixtures')!;
const darkMdl =
  'ashfox 1\nmodel village_lantern { resource R : rig_contract { joint root { parent = none; role = root; channels = (rotation, scale); } } skeleton S : R { bind root { parent_origin = (0,0,0); } } surface s { material = opaque; texture a { density = 1; background = b; background_alpha = 255; palette { b = (#444444,#666666,#888888); } chart c { layout = box; fill = b; } } } component C { requires rig f : R; requires surface m : s; bind bone root to f.root; geometry { bone root { cube b { at = (-2u,0,-2u); size = (4u,32u,4u); surface = m.c; } } } } settings { density = 16; forward = south; profile = prop; } skeleton = S; use u : C { f = R; m = s; } }';
const compile = (dark = false, libs = std) => {
  const pkg = (n: string, r: string, e: string) =>
    `{"name":"${n}","root":"assets/${r}","manifest":{"format":"ashfox-package","version":1,"dependencies":[],"modules":[],"entries":[{"name":"${e}","path":"${e}.ashfox"}]}}`;
  const ps = [pkg('w', 'worlds', 'p'), ...(dark ? [pkg('d', 'models', 'village_lantern')] : [])];
  const cfg = `{"format":"ashfox-workspace","version":1,"name":"ps","packages":[${ps}],"include":["assets/**/*.ashfox"],"ignore":["dist/**"],"build":{"directory":"dist"},"exports":[]}`;
  const vl = dark ? '../models/village_lantern.ashfox' : 'std/asset/prop/village_lantern';
  const source = `ashfox 1\nworld p {\nimport "${vl}" as village_lantern;\nimport "std/asset/street/cbd_streetlamp" as cbd_streetlamp;\nimport "std/asset/street/modern_streetlight" as modern_streetlight;\nterrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }\nregion flat { landform = continent; at = (0, 0); radius = 48; elevation = 12; climate = temperate; blend = 0; }\npoi vu { asset = village_lantern; at = (-8.5, 0.5); }\npoi mc { asset = modern_streetlight; at = (0.5, 0.5); }\npoi cr { asset = cbd_streetlamp; at = (10.5, 0.5); facing = east; scale = 1.25; }\n}`;
  const files = [{ path: 'assets/worlds/p.ashfox', source }];
  if (dark) files.push({ path: 'assets/models/village_lantern.ashfox', source: darkMdl });
  return compileDirectoryWorkspace(cfg, files, libs);
};
const diag = (r: ReturnType<typeof compile>) =>
  r.ok ? [] : r.diagnostics.map((d) => `${d.file}:${d.message}`);
const mid = (p: readonly (readonly [number, number, number])[]) =>
  [0, 1, 2].map((k) => (Math.min(...p.map((v) => v[k]!)) + Math.max(...p.map((v) => v[k]!))) / 2);
const cmp = (a: readonly number[], b: readonly number[]) => a[0]! - b[0]! || a[2]! - b[2]!;
registerTest(
  waitForMeshoptEncoder().then(() => {
    const ok = compile();
    assert.ok(ok.ok, ok.ok ? '' : diag(ok).join('\n'));
    const w = ok.products.find((p) => p.kind === 'world')!.world;
    assert.equal(w.pois.filter((p) => p.asset === 'cbd_streetlamp').length, 1);
    const wl = w.fixtures.wall_lantern?.light;
    assert.deepEqual([wl?.height, wl?.reach], [1.875, 0.0625]);
    const cases = [
      ['vu', ['light_poi_vu']],
      ['mc', ['light_poi_mc']],
      ['cr', ['light_poi_cr_0', 'light_poi_cr_1']],
    ] as const;
    for (const [n, ids] of cases) {
      const poi = w.pois.find((x) => x.name === n)!;
      const b = resolvePropBundle(poi.asset, w.models);
      assert.ok(
        Math.abs(b.bounds.min[1]) <= 1e-4 && b.bounds.max[1] >= 4 && b.bounds.max[1] <= 5.5,
      );
      const pos = b.emissive!.positions;
      const pts = Array.from(
        { length: pos.length / 3 },
        (_, i) => [pos[i * 3]!, pos[i * 3 + 1]!, pos[i * 3 + 2]!] as const,
      );
      const raw =
        poi.asset === 'cbd_streetlamp'
          ? [mid(pts.filter((v) => v[0] < 0)), mid(pts.filter((v) => v[0] > 0))]
          : [mid(pts)];
      const exp = raw
        .map(([x, y, z]) =>
          placementWorldPoint(poi, [x! * poi.scale, y! * poi.scale, z! * poi.scale]),
        )
        .sort(cmp);
      const act = ids
        .map((id) => w.worldState.nightLights.find((l) => l.id === id)!.position)
        .sort(cmp);
      act.forEach((p, i) =>
        assert.ok(Math.hypot(p[0] - exp[i]![0], p[1] - exp[i]![1], p[2] - exp[i]![2]) <= 1 / 16),
      );
    }
    const sp = { position: [2, 10, -3] as const, facingDeg: 270, scale: 1.5 };
    const sl = fl.buildUrbanNightLights(
      'light_t',
      sp,
      fl.resolveUrbanNightLightProfile(w.fixtures, 'cbd_streetlamp', sp.position, 't')!,
    );
    assert.deepEqual(
      sl.map((l) => l.id + ':' + l.intensity),
      ['light_t_0:48', 'light_t_1:48'],
    );
    const rLibs = new Map([
      ...std,
      [
        'std/world/dressing/fixtures',
        stdFix.replace('height = 1.875; reach = 0.0625;', 'reach = 0;'),
      ],
    ]);
    assert.ok(
      /fixtures\.ashfox.*WallLanternFixture.*wall_lantern/.test(
        diag(compile(false, rLibs)).join('\n'),
      ),
    );
    assert.ok(
      /fixtures\.ashfox.*VillageLanternFixture.*village_lantern/.test(
        diag(compile(true)).join('\n'),
      ),
    );
  }),
);
