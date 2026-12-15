import { testTreePackage } from '../support/trees';
import assert from 'node:assert/strict';
import { worldWorkspaceConfig, worldSource, libraryFiles } from './worldproviders';
import { compileDirectoryWorkspace } from '../support/camera';
import { propSource, markerFile, finishFile } from '../support/propmodel';
const asset = 'probe.crashed_probe';
const source = worldSource
  .replace('  outputs', '  import "../models/props/crashed_probe.ashfox" as probe;\n  outputs')
  .replace('wall_lantern', asset)
  .replace(
    '  poi lamp',
    '  scatter wreck { asset = probe.crashed_probe; density = 0.002; }\n  poi lamp',
  );
const modelSource = propSource('wall_lantern')
  .replace('model wall_lantern', 'model crashed_probe')
  .replace(
    '  skeleton = fixture.S;',
    '  anchor glow : std.toggle_light { at = (0u, 8u, 0u); default_on = true; color = "#ccaa44"; }\n  skeleton = fixture.S;',
  );
const compile = (world: string, model = modelSource) =>
  compileDirectoryWorkspace(worldWorkspaceConfig.replaceAll('wall_lantern', 'crashed_probe'), [
    ...libraryFiles,
    markerFile(),
    finishFile(['wall_lantern']),
    { path: 'assets/models/props/crashed_probe.ashfox', source: model },
    { path: 'assets/worlds/prop_lookup_world.ashfox', source: world },
  ]);
const result = compile(source);
assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
const model = result.products.find((p) => p.kind === 'model');
const product = result.products.find((p) => p.kind === 'world');
assert.ok(model && product);
const { world } = product;
assert.equal(world.models?.get(asset), model.model);
assert.ok(world.scatters.length > 0);
assert.equal(world.fixtures[asset]?.solidM, 0.75);
assert.deepEqual(world.fixtures[asset]?.half, [0.25, 0.1875]);
const lights = world.worldState.nightLights;
assert.equal(lights.length, world.scatters.length + 1);
for (const [i, p] of [...world.pois, ...world.scatters].entries()) {
  const [x, y, z] = p.position;
  assert.equal(lights[i]?.color, '#ccaa44');
  assert.deepEqual(lights[i]?.position, [x, y + 0.5 * p.scale, z]);
}

const withTraits = (fields: string) =>
  modelSource.replace('  settings', '  traits { ' + fields + ' }\n  settings');
const pair = (x: number) =>
  source.replace(
    '  scatter wreck',
    '  poi second { asset = probe.crashed_probe; at = (' + x + ', 0.5); }\n  scatter wreck',
  );

const rejects = (input: string, model: string, code: string, message: RegExp) => {
  const res = compile(input, model);
  assert.ok(!res.ok);
  assert.equal(res.diagnostics[0]?.code, code);
  assert.match(res.diagnostics[0]!.message, message);
};
rejects(pair(0.5), modelSource, 'world.layout', /occupied by second/);
assert.ok(compile(pair(-0.5)).ok);
rejects(pair(-0.5), withTraits('clearance = 0.3m;'), 'world.layout', /occupied by second/);
rejects(source, withTraits('mount = wall;'), 'world.import', /ground-mounted model/);
rejects(source.replace(asset, 'probe.missing'), modelSource, 'world.import', /probe.missing/);
rejects(source.replaceAll(asset, 'wall_lantern'), modelSource, 'world.import', /referenced prop/);

const roadside = source
  .replace(
    /  terrain .*\n  region .*/,
    '  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 42; }\n  region meadow { landform = continent; at = (0, 0); radius = 100; elevation = 24; climate = temperate; }',
  )
  .replace(
    /  scatter wreck.*\n  poi lamp.*/,
    `  road main { from = (-32,-12); to = (32,-12); width = 4; max_slope = 0.8; }
  scatter lights { query = { all = [street_light]; }; along = road; spacing = 14m; }`,
  );
const tagged = withTraits('tags = [street_light];');
const street = compile(roadside, tagged);
assert.ok(street.ok, JSON.stringify(street.ok ? [] : street.diagnostics));
const placements = street.products.find((p) => p.kind === 'world')!.world.scatters;
assert.ok(placements.length >= 2, JSON.stringify(placements));
for (const [i, placement] of placements.entries()) {
  assert.equal(placement.asset, asset);
  const [x, , z] = placement.position;
  assert.ok(z > -12 && z < -5);
  for (const other of placements.slice(0, i)) {
    assert.ok(Math.hypot(x - other.position[0], z - other.position[2]) >= 14);
  }
}
rejects(roadside, modelSource, 'world.import', /No matching asset/);

rejects(
  roadside.replace('query =', 'asset = probe.crashed_probe; query ='),
  tagged,
  'world.syntax',
  /one scatter asset/,
);
rejects(roadside.replace('14m', '0m'), tagged, 'world.syntax', /spacing/);
rejects(roadside.replace('all =', 'only ='), tagged, 'world.syntax', /all, any or none/);

const config = JSON.parse(worldWorkspaceConfig.replaceAll('wall_lantern', 'crashed_probe'));
config.packages[0].manifest.entries.push({ name: 'spare', path: 'spare.ashfox' });
const unused = compileDirectoryWorkspace(JSON.stringify(config), [
  ...libraryFiles,
  markerFile(),
  finishFile(['wall_lantern', 'spare']),
  { path: 'assets/models/props/crashed_probe.ashfox', source: tagged },
  {
    path: 'assets/models/props/spare.ashfox',
    source: propSource('spare'),
  },
  {
    path: 'assets/worlds/prop_lookup_world.ashfox',
    source: roadside.replace(
      '  outputs',
      '  import "../models/props/spare.ashfox" as spare;\n  outputs',
    ),
  },
]);
assert.ok(!unused.ok);
assert.equal(unused.diagnostics[0]?.code, 'world.import');
assert.match(unused.diagnostics[0]!.message, /model matching a scatter query.*spare/);

const tree = testTreePackage(['english_oak']);
const treeConfig = JSON.parse(worldWorkspaceConfig.replaceAll('wall_lantern', 'crashed_probe'));
treeConfig.packages.push(tree.package);
const idleTree = compileDirectoryWorkspace(JSON.stringify(treeConfig), [
  ...libraryFiles,
  ...tree.files,
  markerFile(),
  finishFile(['wall_lantern']),
  { path: 'assets/models/props/crashed_probe.ashfox', source: modelSource },
  {
    path: 'assets/worlds/prop_lookup_world.ashfox',
    source: source.replace(
      '  outputs',
      '  import "../structures/trees/english_oak.ashfox" as english_oak;\n  outputs',
    ),
  },
]);
assert.ok(!idleTree.ok);
assert.equal(idleTree.diagnostics[0]?.code, 'world.import');
assert.match(idleTree.diagnostics[0]!.message, /structure import consumed.*english_oak/);
