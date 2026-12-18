import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compileDirectoryWorkspace,
  compiledModelToProjectDocument,
  compileModelGlbBytes,
  describeVirtualModule,
  evaluateAssetQuality,
} from '../../src';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';
import { workspaceJson } from './asset/fixture';
import { decodePrimitive, parseGlb } from '../support/glb';

const STD_DIR = path.join(path.resolve(__dirname, '../../../..'), 'packages/library/std');
const virtualLibs = loadStdLibsCached();

const compileFoliage = (
  entryName: string,
  surf: string,
  comp: string,
  charts: string,
  extra = '',
) => {
  const entryPath = `models/${entryName}.ashfox`;
  const source = `ashfox 1\nmodel ${entryName} {\n  import "std/model/motion/nature" as nat;\n  import "std/model/nature/foliage" as fol;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = nat.FoliageSkeleton;\n  motions = [nat.wind_sway];\n  surface skin: fol.${surf} { material = double; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } ${charts} } }\n  use main : fol.${comp} { ${extra} skeleton = nat.FoliageRig; skin = skin; }\n}`;
  const res = compileDirectoryWorkspace(
    workspaceJson({
      name: 'stdgenre_verify',
      pkgName: 'app',
      entries: [{ name: entryName, path: entryPath }],
    }),
    [{ path: `assets/${entryPath}`, source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, `Failed ${comp}: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`);
  const prod = res.ok ? res.products.find((p) => p.kind === 'model') : undefined;
  assert.ok(prod?.kind === 'model');
  return prod;
};

const grassProd = compileFoliage(
  'fol_test',
  'GrassSurface',
  'GrassTuft',
  'chart blade { layout = flat; fill = tone; }',
);
const fernProd = compileFoliage(
  'fern_test',
  'FernSurface',
  'FernCluster',
  'chart frond { layout = flat; fill = tone; }',
);
const reedProd = compileFoliage(
  'reed_test',
  'ReedSurface',
  'Reeds',
  'chart stalk { layout = box; fill = tone; } chart cattail { layout = box; fill = tone; } chart blade { layout = flat; fill = tone; }',
);

const assertNoFloating = (label: string, prod: ReturnType<typeof compileFoliage>) => {
  const audit = evaluateAssetQuality(prod);
  for (const gateId of ['no_disconnected_floating_parts', 'no_buried_hidden_cubes'] as const) {
    const gate = audit.hardGates.find((g) => g.id === gateId);
    assert.equal(gate?.passed, true, `${label}: ${gate?.message ?? `missing ${gateId}`}`);
  }
  return prod;
};

const bushCharts = (extra = '') =>
  `chart stem { layout = box; fill = tone; } chart leaf_low { layout = flat; fill = tone; } ${extra} chart leaf_top { layout = flat; fill = tone; }`;
const berryProd = assertNoFloating(
  'BerryBush',
  compileFoliage(
    'bush_test',
    'BushSurface',
    'BerryBush',
    bushCharts(
      'chart leaf_mid { layout = flat; fill = tone; } chart berry { layout = flat; fill = tone; }',
    ),
  ),
);
assertNoFloating(
  'Bush',
  compileFoliage(
    'plain_bush_test',
    'ShrubSurface',
    'Bush',
    bushCharts('chart leaf_mid { layout = flat; fill = tone; }'),
  ),
);
assertNoFloating('Hedge', compileFoliage('hedge_test', 'HedgeSurface', 'Hedge', bushCharts()));
assertNoFloating(
  'Hedge(1.5)',
  compileFoliage('hedge_scaled_test', 'HedgeSurface', 'Hedge', bushCharts(), 'hedge_scale = 1.5;'),
);

const foliageExports = new Set(
  describeVirtualModule(
    'std/model/nature/foliage',
    virtualLibs.get('std/model/nature/foliage')!,
  ).exports.map((e) => e.name),
);
for (const kept of [
  'GrassTuft',
  'FernCluster',
  'Reeds',
  'FallenLog',
  'Bush',
  'BerryBush',
  'Hedge',
]) {
  assert.ok(foliageExports.has(kept), `std/model/nature/foliage keeps ${kept}`);
}
for (const deleted of ['OakTree', 'BirchTree', 'PineTree', 'TreeSurface']) {
  assert.equal(foliageExports.has(deleted), false, `std/model/nature/foliage removed ${deleted}`);
}

const glbTriangleNormals = async (prod: ReturnType<typeof compileFoliage>) => {
  const glb = await compileModelGlbBytes(compiledModelToProjectDocument(prod.model));
  const { doc, bin } = parseGlb(glb);
  const normals: [number, number, number][] = [];
  let totalTris = 0;
  for (let mi = 0; mi < doc.meshes.length; mi += 1) {
    const node = doc.nodes.find((n) => n.mesh === mi) ?? { mesh: mi };
    for (let pi = 0; pi < doc.meshes[mi]!.primitives.length; pi += 1) {
      const m = decodePrimitive(doc, bin, node, pi);
      for (let t = 0; t < m.indices.length; t += 3) {
        totalTris += 1;
        const [a, b, c] = [m.indices[t]! * 3, m.indices[t + 1]! * 3, m.indices[t + 2]! * 3];
        const e1 = [
          m.positions[b]! - m.positions[a]!,
          m.positions[b + 1]! - m.positions[a + 1]!,
          m.positions[b + 2]! - m.positions[a + 2]!,
        ];
        const e2 = [
          m.positions[c]! - m.positions[a]!,
          m.positions[c + 1]! - m.positions[a + 1]!,
          m.positions[c + 2]! - m.positions[a + 2]!,
        ];
        const nx = e1[1]! * e2[2]! - e1[2]! * e2[1]!;
        const ny = e1[2]! * e2[0]! - e1[0]! * e2[2]!;
        const nz = e1[0]! * e2[1]! - e1[1]! * e2[0]!;
        const len = Math.hypot(nx, ny, nz);
        if (len >= 1e-6) normals.push([nx / len, ny / len, nz / len]);
      }
    }
  }
  return { doc, normals, totalTris };
};

const verifyFoliageCrossGlbs = async (): Promise<void> => {
  for (const [label, prod, exactTriCount] of [
    ['GrassTuft', grassProd, 8],
    ['FernCluster', fernProd, 8],
    ['Reeds', reedProd, undefined],
  ] as const) {
    const { normals, totalTris } = await glbTriangleNormals(prod);
    if (exactTriCount !== undefined) assert.equal(totalTris, exactTriCount, label);
    const diag = normals
      .filter(([, uy]) => Math.abs(uy) < 1e-3)
      .filter(([ux]) => Math.abs(Math.abs(ux) - Math.SQRT1_2) < 0.05);
    const uniqueAxes: [number, number, number][] = [];
    for (const n of diag) {
      if (!uniqueAxes.some((u) => Math.abs(u[0] * n[0] + u[1] * n[1] + u[2] * n[2]) > 0.99))
        uniqueAxes.push(n);
    }
    assert.equal(uniqueAxes.length, 2, `${label}: expected 2 cross axes`);
    const dot = Math.abs(
      uniqueAxes[0]![0] * uniqueAxes[1]![0] +
        uniqueAxes[0]![1] * uniqueAxes[1]![1] +
        uniqueAxes[0]![2] * uniqueAxes[1]![2],
    );
    assert.ok(dot < 0.02, `${label}: |dot|=${dot}`);
  }
  for (const [label, prod] of [
    ['GrassTuft', grassProd],
    ['BerryBush', berryProd],
  ] as const) {
    const planes = Object.values(prod.model.scene.nodes).filter((n) => n.kind === 'plane');
    assert.ok(
      planes.length > 0 &&
        planes.every(
          (p) => p.sidedness === 'double' && p.faces.front.enabled && p.faces.back.enabled,
        ),
      label,
    );
    const { doc, normals } = await glbTriangleNormals(prod);
    const mats = (doc as { materials?: { alphaMode?: string }[] }).materials;
    assert.ok(
      mats?.some((m) => m.alphaMode === 'MASK'),
      label,
    );
    assert.ok(
      normals.some((n) => normals.some((o) => n[0] * o[0] + n[1] * o[1] + n[2] * o[2] < -0.99)),
      label,
    );
  }
  assert.ok(fs.statSync(path.join(STD_DIR, 'model', 'nature', 'foliage.ashfox')).size <= 20000);
};

registerTest(verifyFoliageCrossGlbs());
