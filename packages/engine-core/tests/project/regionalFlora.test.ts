import assert from 'node:assert/strict';
import * as regional from '../../src/compiler/world/regional';
import { createWorkspace, grid, inputOf, tilesOf, TOWN } from '../support/regionalplan';

// The factor on ground plants thins them and nothing else; unstated is 1.
const lamps = 'populate lamps { along = main; use = k.post; spacing = 10b; }';
const planted = (floraDensity?: number) => {
  const result = regional.planRegionalWorld({ ...inputOf(1, lamps), floraDensity });
  assert.ok(result.ok);
  return count(tilesOf(result.plan));
};
const count = (tiles: regional.RegionalTile[]) => {
  const plants = tiles.flatMap((tile) => tile.decorations.flatMap((group) => [...group.cells]));
  return { tiles, plants: plants.length, objects: tiles.flatMap((tile) => tile.objects) };
};
const [usual, none, half] = [planted(), planted(0), planted(0.5)];
assert.ok(usual.objects.length > 0);
assert.deepEqual(planted(1).tiles, usual.tiles);
assert.equal(planted(2).plants, usual.plants, 'a chance is at most 1');
assert.ok(none.plants === 0 && half.plants > 0 && half.plants < usual.plants);
assert.deepEqual(none.objects, usual.objects);

// Plan rows that need no town of their own: density, sizes, the digest, sockets and interiors.
const grown = (density: number) => {
  const asked = `populate trees { in = core; use = k.tree; density = ${density}; }`;
  const result = regional.planRegionalWorld(inputOf(1, asked));
  assert.ok(result.ok);
  return result.plan.zones.flatMap((zone) => zone.objects).length;
};
const [thin, thick] = [grown(0.001), grown(0.002)];
assert.ok(thin > 0 && thick > 1.8 * thin && thick < 2.2 * thin, `${thin} and ${thick} trees`);
const wide = regional.planRegionalWorld({ ...inputOf(1, ''), objectOf: () => grid([3, 1, 1]) });
assert.equal(wide.ok || wide.error.code, 'world.decoration-too-large');
const ws = createWorkspace();
const townInput = inputOf(1, TOWN);
ws.put('a/world.ashfox', townInput.source);
const entry = { ...townInput, packages: ws.read.packages!, readSource: ws.read };
const digest = () => regional.collectWorldDependencies(entry).digest;
const before = digest();
ws.put('a/aside.ashfox', 'ashfox 1 model aside { }');
assert.equal(digest(), before, 'an unrelated file changed the digest');
ws.put('a/world.ashfox', ws.read('a/world.ashfox')!.replace(/}$/, 'preview a { camera = top; } }'));
assert.equal(digest(), before, 'a preview changed the digest');
for (const path of ['a/spare.ashfox', 'a/quay/quay.ashfox']) {
  const source = ws.read(path)!;
  ws.put(path, `${source}\n`);
  assert.notEqual(digest(), before, `${path} belongs to the closure`);
  ws.files.delete(path);
  assert.throws(digest, /world\.missing-source|is missing/);
  ws.put(path, source);
}
for (const other of ['a', 'z']) {
  for (const [z, clear] of [
    [0, true],
    [4, false],
    [5, false],
  ] as const) {
    const result = regional.planRegionalWorld(
      inputOf(
        1,
        `
      zone ${other} { on = ground; scale = small; density = k.outer; }
      place room { in = core; use = m.hall; count = 1; at = (0b,40b,0b); mount = floating; }
      place beam { in = ${other}; use = m.deck; count = 1; at = (3b,42b,${z}b); mount = floating; }`,
        { interiors: true },
      ),
    );
    assert.equal(result.ok, clear, result.ok ? '' : result.error.message);
    if (!result.ok) assert.equal(result.error.code, 'world.invalid-placement');
  }
}
for (const name of ['hall', 'court', 'reversed']) {
  const input = inputOf(
    1,
    `place a { in = core; use = m.${name}; count = 1; at = (0b, 40b, 4b); turn = 1; mount = floating; }
    place b { in = core; use = m.${name}; count = 1; at = (24b, 40b, -4b); turn = 3; mount = floating; }
    place span { in = core; use = m.deck; count = 1; join = bridge; start = a.gate; end = b.gate; }`,
    { interiors: true },
  );
  const result = regional.planRegionalWorld(input);
  if (name === 'reversed')
    assert.match(result.ok ? '' : result.error.message, /unique exterior socket/);
  else assert.ok(result.ok, result.ok ? '' : name + ': ' + result.error.message);
  const ports = input.intent.places.find((p) => p.name === 'a')!.use[0]!.ports!;
  assert.deepEqual(
    ports.map((p) => [p.outward, ...p.cell, p.widthBlocks, p.heightTicks]),
    [[{ dx: 0, dz: 1 }, 5, 2, 7, 3, 4]],
  );
  if (name === 'reversed') continue;
  // A three-wide door leaves no legal chair position in this two-row hall.
  const file = 'a/entry.ashfox';
  const source = ws.read(`a/${name}.ashfox`)!;
  const turned = source
    .replace('(9b,6b,12b)', '(12b,6b,9b)')
    .replace('floor ground', 'prefab unit { floor ground')
    .replace(/anchor gate [^}]*}/, '} place unit { at = (11b,0b,0b); rotate = 90; }');
  for (const body of [source, turned]) {
    ws.put(file, body);
    const cells = ws.compile(file).interiors![0]!.playable_meta.clear_path_cells;
    const entry = cells.map(([x, y, z]) => (body === turned ? [z, y, 11 - x] : [x, y, z]));
    assert.deepEqual(
      entry.sort(),
      [3, 4, 5].flatMap((x) => [
        [x, 1, 5],
        [x, 1, 6],
      ]),
    );
    const chair = 'place tall { asset = chair; at = (4,1,5); facing = north; }';
    const furnished = body
      .replace('import ', 'import "std/asset/furniture/oak_chair" as chair; import ')
      .replace('arch = rustic; }', `arch = rustic; } ${chair}`);
    ws.put(file, furnished);
    assert.throws(() => ws.compile(file), /prop tall has no free supported placement/);
  }
}
