import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { withDelivery } from '../support/regionalfaces';
import { readRegionalWorld } from '../../src/compiler/directory/regionalWorld';
import { regionalSource, STREETS, COAST_TERRAIN } from '../../../sdk/tests/support/regionalworld';
import { registerTest } from '../support/pending';
import { COMPACT, KIT, deliveryWorld } from '../../../sdk/tests/support/regionaldelivery';
import { inParts } from '../../../sdk/tests/support/regionalparts';

registerTest(inParts(0));

registerTest(
  withDelivery(async (root) => {
    const volume = 'op = subtract; shape = sweep; width = [2b, 2b]; headroom = [6b, 6b];';
    const bank = `export district bank { volume channel { ${volume} low = (-8b, 1b, -2b); high = (8b, 10b, 2b);
      axis_x = [-6b, 6b]; axis_z = [0b, 0b]; floor = [1b, 2b]; } }`;
    const level = (s: string) =>
      s.replace('relief = 10m', 'relief = 0m').replace(/landform bay [^}]+}/, '');
    const kit = level(KIT).replace('export terrain', bank + ' export terrain');
    const publish = async (body: string) => {
      const ops = `terrain ground {
        volume rise { op = union; low = (-4b, 6b, -8b); high = (4b, 8b, 8b); }
        ${body}
        volume lake { op = fill; body = lake; low = (-2b, 2b, -8b); high = (2b, 6b, 8b); }`;
      const source = COMPACT.replace('terrain ground {', ops);
      return (await publishRegional(root, delivery.writeRegional(deliveryWorld(source, kit).world)))
        .generation;
    };
    assert.equal(
      await publish('district quay { use = k.bank; origin = (0b, 1b, 0b); turn = 1; }'),
      await publish(`volume quay__channel { ${volume} low = (-2b, 2b, -8b); high = (2b, 11b, 8b);
      axis_x = [0b, 0b]; axis_z = [6b, -6b]; floor = [2b, 3b]; }`),
    );
    const layout = (size: string, flat = '') => {
      const source = regionalSource({
        'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; import "./court.ashfox" as c;
          seed = 1; block = 1m; eye_above = 40m; travel = (128m, 128m); projection_scale = 1;
          terrain ground { preset = k.coast; size = (512m, 512m);
          ${flat ? '' : 'district west { use = c.bank; origin = (-8b, 1b, 0b); turn = 1; }'} } ${flat} }`,
        'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${level(COAST_TERRAIN)} ${STREETS} }`,
        'a/court.ashfox': `ashfox 1 module court { import "./kit.ashfox" as k; export district bank {
          zone base { on = terrain; scale = small; density = k.inner; civic = a; at = (3b, 5b); frame = terrain; ${size} }
          plaza a { in = base; size = (7b, 7b); at = (1b, 10b); frame = zone; style = k.yard; } } }`,
      });
      return readRegionalWorld(source).layOut().zones[0]!;
    };
    const expected = layout(
      '',
      `
      zone west__base { on = ground; scale = small; density = k.inner; civic = west__a;
        at = (-3b, -3b); frame = terrain; }
      plaza west__a { in = west__base; size = (7b, 7b); at = (10b, -2b); frame = zone; style = k.yard; }`,
    );
    assert.deepEqual(expected.bounds, { minX: -256, minZ: -256, maxX: 252, maxZ: 252 });
    for (const size of ['', 'size = (512b, 512b);']) assert.deepEqual(layout(size), expected);
    for (const w of [7, 8]) {
      const picture = (turn: number) => {
        const source = regionalSource({
          'a/w.ashfox': `ashfox 1 world w { import "./kit.ashfox" as k; import "./court.ashfox" as c;
          seed = 1; block = 1m; eye_above = 40m; travel = (128m, 128m); projection_scale = 1;
          terrain ground { preset = k.coast; size = (128m, 128m);
            district test { use = c.bank; origin = (-20b, 7b, -20b); turn = ${turn}; } } }`,
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
          ${level(COAST_TERRAIN)} ${STREETS.replace('bend = 5b', 'bend = 1b')}
          export structure porch = "./porch.ashfox" { plinth = 0b; vines = []; } }`,
          'a/porch.ashfox': `ashfox 1 structure porch { import "std/structure/block/solids" as s;
          size = (${w}b, 1b, 7b); palette { deck = s.block_oak_planks; }
          box { from = (0b, 0b, 0b); to = (${w - 1}b, 0b, 6b); block = deck; } }`,
          'a/court.ashfox': `ashfox 1 module court { import "./kit.ashfox" as k;
          import "std/world/block/vegetation" as p; export district bank {
            volume seat { op = subtract; low = (0b, -1b, 0b); high = (${w}b, 5b, 7b); }
            zone park { on = terrain; scale = small; density = k.inner; size = (${32 + w}b, 40b);
              civic = a; loops = 0; walk_width = 2; walk_surface = k.gravel; }
            plaza a { in = park; size = (7b, 7b); at = (-9b, -12b); frame = zone; style = k.yard; }
            plaza b { in = park; size = (7b, 7b); at = (-9b, 12b); frame = zone; style = k.yard; }
            path lane { in = park; rank = local; street = k.lane; surface = k.gravel; from = a; to = b; }
            place deck { in = park; use = k.porch; count = 1; at = (0b, -1b, 0b); }
            populate plants { along = lane; use = p.short_grass; spacing = 1b; } } }`,
        });
        const zone = readRegionalWorld(source).layOut().zones[0]!;
        const cell = (x: number, z: number) => {
          for (let n = turn; n > 0; n--) [x, z] = [2 * -20 - 1 - z, x];
          return x + ',' + z;
        };
        const lot = zone.structures[0]!.lot;
        const cells = zone.ground.map((g) => g.surface + ':' + cell(g.x, g.z));
        assert.ok(zone.objects.some((o) => o.kind === 'block'));
        for (const { origin } of zone.objects) cells.push('plant:' + cell(origin.x, origin.z));
        for (let x = lot.minX; x <= lot.maxX; x++)
          for (let z = lot.minZ; z <= lot.maxZ; z++) cells.push('deck:' + cell(x, z));
        return cells.sort();
      };
      const initial = picture(0);
      for (const turn of [1, 2, 3]) assert.deepEqual(picture(turn), initial);
    }
  }),
);
