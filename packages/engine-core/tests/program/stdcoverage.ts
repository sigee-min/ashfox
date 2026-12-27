import { measureModelParts } from '../../src/model/collider';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { compileDirectoryWorkspace } from '../support/camera';
import { cameraSpec, lookSpec, STD_INDEX } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateAssetQuality,
  mergeVirtualLibraryFiles,
  virtualLibraryLogicalPath,
} from '../../src';
import { scanStdLibrary } from './stdexport/scan';

const nested = 'std/model/motion/humanoid/shooter/stance';
assert.equal(virtualLibraryLogicalPath(nested), `library/${nested}.ashfox`);
assert.throws(
  () => virtualLibraryLogicalPath(`${nested}/extra`),
  /Invalid virtual library specifier/,
);

const modules = scanStdLibrary();
const library = new Map([...modules].map(([spec, mod]) => [spec, mod.source]));
const sources = fs
  .readdirSync(path.resolve(__dirname, '../../../../packages/library/std'), {
    recursive: true,
    encoding: 'utf8',
  })
  .filter((file) => file.endsWith('.ashfox'));
assert.ok(modules.has('std/sprite/tile/foliage'));
assert.equal(modules.size, sources.length);

// Probe each module independently. A direct import of every module at once would
// hide missing transitive dependencies and accidental eager loading.
const checkClosure = (spec: string) => {
  const expected = new Set([spec]);
  for (const current of expected) {
    const mod = modules.get(current);
    assert.ok(mod, `Unresolved import ${current} from ${spec}`);
    for (const dependency of mod.imports.values()) expected.add(dependency);
    // Standard structures with traits also load the surface and design registries.
    if (/^structure /mu.test(mod.source)) {
      expected.add('std/world/surface/terrain');
      expected.add('std/world/surface/structure');
    }
  }
  if ([...expected].some((dep) => /^(model|structure) /mu.test(modules.get(dep)!.source))) {
    expected.add(STD_INDEX);
    expected.add(cameraSpec);
    expected.add(lookSpec);
  }
  const input = {
    path: 'assets/probe.ashfox',
    source: `ashfox 1 module probe { import "${spec}" as subject; }`,
  };
  const resolved = mergeVirtualLibraryFiles([input], library, (path, source) => ({ path, source }));
  assert.deepEqual(
    resolved.map((file) => file.path).sort(),
    [input.path, ...[...expected].map(virtualLibraryLogicalPath)].sort(),
    spec,
  );
  for (const current of expected) {
    assert.equal(
      resolved.find((file) => file.path === virtualLibraryLogicalPath(current))?.source,
      library.get(current),
    );
  }
};

const structureModules = [
  'std/world/surface/terrain',
  'std/world/surface/textures',
  'std/world/surface/structure',
  'std/world/leaf/canopy',
  'std/structure/surface/materials',
  'std/structure/surface/textures',
  'std/structure/surface/blocks',
  'std/structure/surface/fixtures',
  'std/structure/block/bluebed',
  'std/structure/block/fixtures',
  'std/structure/block/lighting',
  'std/structure/block/redbed',
  'std/structure/block/shapes',
  'std/structure/block/solids',
  'std/structure/block/tables',
  'std/structure/block/trees',
];
const checkHall = () => {
  const hall = {
    path: 'assets/structures/hall.ashfox',
    source: `ashfox 1
structure hall {
  import "std/asset/notice_board" as board;
  size = (5b,5b,5b);
  palette { sign = asset(board, oak_planks); }
  set { at = (2b,1b,2b); block = sign; facing = north; }
}`,
  };
  const config = buildStandaloneWorkspace({
    entries: [{ name: 'hall', path: hall.path }],
    filePaths: [hall.path],
  });
  const result = compileDirectoryWorkspace(config.configJson, [hall], library);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(result.products.length, 1);
  assert.equal(result.products[0]?.kind, 'structure');
  const unused = mergeVirtualLibraryFiles(
    [{ path: hall.path, source: 'ashfox 1 structure hall {}' }],
    library,
    (path, source) => ({ path, source }),
  );
  assert.deepEqual(
    unused.map((item) => item.path).sort(),
    [hall.path, virtualLibraryLogicalPath(STD_INDEX)].sort(),
  );

  const boardSpec = 'std/asset/notice_board';
  const probe = {
    path: hall.path,
    source: `ashfox 1 structure hall { import "${boardSpec}" as board; }`,
  };
  const closurePaths = (input: typeof hall) =>
    mergeVirtualLibraryFiles([input], library, (path, source) => ({ path, source }))
      .map((file) => file.path)
      .sort();
  const probePaths = [
    ...unused.map((item) => item.path),
    ...[boardSpec, 'std/model/grain', 'std/model/rig/rigid', cameraSpec, lookSpec].map(
      virtualLibraryLogicalPath,
    ),
  ];
  assert.deepEqual(closurePaths(probe), probePaths.sort());
  assert.deepEqual(
    closurePaths(hall),
    [...probePaths, ...structureModules.map(virtualLibraryLogicalPath)].sort(),
  );
};
const furniture = [...library].flatMap(([spec, source]) =>
  spec.startsWith('std/asset/furniture/') && /^model /mu.test(source) ? [spec] : [],
);
const props = ['std/asset/notice_board', 'std/asset/prop/village_lantern'];
const controls = new Map([
  ['barn_door', ['swing_open', 'pull_left', 'left']],
  ['sliding_door', ['slide_shut', 'pull_right', 'right']],
  ['mast_flag', ['flutter', 'tassel', 'fly']],
  ['shop_banner', ['sway', 'tassel', 'fly']],
  ['sailing_boat', ['trim', 'sail', 'boom']],
  ['freight_cart', ['drive', 'hitch', 'drawbar']],
]);
// Each model is a standalone entry. Also exercise the public collection imports in customimports.
const audit = (spec: string) => {
  const name = spec.split('/').at(-1)!;
  const path = 'assets/models/' + name + '.ashfox';
  const source = library.get(spec);
  assert.ok(source, spec);
  const suite = buildStandaloneWorkspace({ entries: [{ name, path }], filePaths: [path] });
  const batch = compileDirectoryWorkspace(suite.configJson, [{ path, source }], library);
  assert.ok(batch.ok, batch.ok ? '' : JSON.stringify(batch.diagnostics));
  assert.equal(batch.products.length, 1);
  const product = batch.products[0];
  assert.ok(product?.kind === 'model');
  const quality = evaluateAssetQuality(product);
  const failures = quality.hardGates.filter((g) => !g.passed).map((g) => name + ' ' + g.message);
  if (props.includes(spec)) return failures;
  if (furniture.includes(spec) && !quality.passed && failures.length === 0)
    failures.push(name + ' ' + quality.score + '/' + quality.threshold);
  const profile = product.assetProfile;
  assert.ok(profile?.sockets.length, name);
  assert.ok(profile.tags.length, name);
  if (['empty_basket', 'spruce_chest', 'open_crate', 'open_barrel'].includes(name)) {
    const bay = product.telemetry?.spaces?.find((s) => s.role === 'cargo');
    assert.deepEqual(bay?.load, [4 / 16, 3 / 16, 4 / 16], name);
    if (name === 'spruce_chest') {
      assert.deepEqual([bay?.clip, bay?.time], ['lid_open', 0.5]);
    }
  }
  const { scene, animations } = product.model;
  const tracks = Object.values(animations).flatMap((clip) => Object.values(clip.channels));
  for (const { targetNodeId, keys } of tracks) {
    const joint = scene.nodes[targetNodeId];
    if (joint?.kind !== 'bone' || !joint.leaf?.startsWith('hinge')) continue;
    const axis = 'xyz'.indexOf(joint.leaf.at(-1)!);
    const angles = keys.map((k) => (Number(k.value[axis]) * Math.PI) / 180);
    const [lo, hi] = [Math.min(0, ...angles), Math.max(0, ...angles)];
    const { min, max } = profile.bounds;
    for (const { node, local } of measureModelParts(scene)) {
      if (node.parentId !== joint.id) continue;
      for (const v of local)
        for (const i of [0, 2] as const) {
          if (i === axis) continue;
          // Wall placement aligns the back to max Z and centres the width.
          const span = Math.ceil(max[i] - min[i]);
          const end = i === 2 ? max[i] : (min[i] + max[i] + span) / 2;
          const [a, b] = [v[i], v[3 - axis - i]! * ((axis + 1) % 3 === i ? -1 : 1)];
          const phase = Math.atan2(b, a);
          const tests = [lo, hi];
          for (let t = phase + Math.ceil((lo - phase) / Math.PI) * Math.PI; t < hi; t += Math.PI)
            tests.push(t);
          for (const t of tests) {
            const x = (joint.transform.pivot[i] + a * Math.cos(t) + b * Math.sin(t)) / 16;
            assert.ok(x >= end - span - 1e-9 && x <= end + 1e-9, name + ' ' + node.id + ' ' + x);
          }
        }
    }
  }
  const control = controls.get(name);
  if (control) {
    const [motion, socket, bone] = control;
    assert.equal(profile.sockets.find((s) => s.id === socket)?.bone, bone, name);
    const clip = Object.values(product.model.animations).find((c) => c.name === motion);
    assert.ok(clip, name);
    if (motion === 'drive' || motion === 'trim') {
      const carrier = motion === 'drive' ? 'body' : 'root';
      const spaces = product.telemetry?.spaces ?? [];
      const seat = spaces.find((s) => s.role === 'seat');
      const bay = spaces.find((s) => s.role === 'cargo' && s.clip);
      assert.equal(seat?.bone, carrier, name);
      assert.equal(bay?.bone, carrier, name);
      assert.deepEqual(bay?.load, [4 / 16, 3 / 16, 4 / 16]);
      assert.equal(bay?.origin[1], 3 / 16);
    }
    if (motion === 'drive') {
      const tracks = Object.values(clip.channels);
      const travel = tracks.find((c) => c.property === 'position')!.keys.at(-1)!.value[2];
      for (const [axle, radius] of [
        ['front_wheels', 5],
        ['rear_wheels', 6],
      ] as const) {
        for (const key of tracks.find((c) => c.targetNodeId === axle)!.keys) {
          const distance = Number(travel) * (key.timeSeconds / clip.durationSeconds);
          const degrees = (Number(key.value[0]) + 360) % 360;
          assert.ok(Math.abs((degrees * Math.PI * radius) / 180 - distance) < 0.001, axle);
        }
      }
    }
  }
  return failures;
};
// A std building is what a user's structure places: compiling it runs the stair, support,
// clearance and seating gates, and every building keeps two floors joined by one stair.
const checkBuilding = (spec: string) => {
  const kit = spec
    .split('/')
    .at(-1)!
    .replace(/(^|_)([a-z])/gu, (_, __, letter: string) => letter.toUpperCase());
  const path = 'assets/structures/plot.ashfox';
  const source = `ashfox 1 structure plot {
  import "${spec}" as kit;
  size = (13b, 26b, 12b);
  place kit.${kit} { at = (0b, 0b, 0b); }
}`;
  const config = buildStandaloneWorkspace({
    entries: [{ name: 'plot', path }],
    filePaths: [path],
  });
  const result = compileDirectoryWorkspace(config.configJson, [{ path, source }], library);
  assert.ok(result.ok, result.ok ? '' : spec + JSON.stringify(result.diagnostics));
  const product = result.products[0];
  assert.ok(product?.kind === 'structure');
  const { rooms, stairs } = product.structure.grid;
  assert.equal(new Set(rooms.map((room) => room.from[1])).size, 2, spec);
  assert.equal(stairs?.length, 1, spec);
};
export const checkLibrary = (full: boolean) => {
  const specs = full
    ? [...modules.keys()]
    : [
        'std/asset/notice_board',
        'std/sprite/tile/foliage',
        'std/asset/furniture/tables',
        'std/structure/arch/medieval',
      ];
  for (const spec of specs) checkClosure(spec);
  if (!full) checkHall();
  const buildings = [...library.keys()].filter((spec) =>
    spec.startsWith('std/structure/buildings/'),
  );
  assert.equal(buildings.length, 9);
  for (const spec of full ? buildings : buildings.slice(0, 1)) checkBuilding(spec);
  const models = full
    ? [...furniture]
    : [
        furniture[0]!,
        'std/asset/furniture/spruce_chest',
        'std/asset/furniture/open_crate',
        'std/asset/furniture/open_barrel',
        'std/asset/furniture/linen_grain_sacks',
        furniture.at(-1)!,
      ];
  for (const name of controls.keys()) models.push('std/asset/prop/' + name);
  models.push(...props);
  assert.ok(new Set(models).size >= 2);
  assert.deepEqual(models.flatMap(audit), []);
  console.log('Verified', specs.length, 'import closures and', models.length, 'models');
};
