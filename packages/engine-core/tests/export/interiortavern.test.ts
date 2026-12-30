import assert from 'node:assert/strict';
import { buildStructureGlbBytes, compileStructureUnits, parseStructureSource } from '../../src';
import { parseGlbJson } from '../support/glb';
import { testInteriorLayoutsInGlb } from '../support/interiorglb';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';

type Playback = { clip: number; duration: number; looping: boolean };
type Timing = { extras: { ashfoxDurationSeconds: number; ashfoxLoop: string } };

const testSunShaftOpenings = (): void => {
  const room = (shaft: string, apron = '', facade = 'hall.south', sole = false) =>
    `floor ground { at = 0b; height = 5b; ${apron} room hall { from = (1b, 1b); size = (7b, 7b); kind = hall; wall = wall; floor = floor; ceiling = floor; interior { dna { arch = rustic; } ${shaft} } } ${sole ? '' : `facade ${facade} { door { at = center; size = (1b, 2b); block = door; } }`}
      facade ${sole ? facade : 'hall.west'} { window { at = center; size = (3b, 2b); y_offset = 1b; glass = glass; } } }`;
  const court = 'room court { from = (1b, 7b); size = (7b, 5b); kind = courtyard; floor = floor; }';
  const outward = 'sun_shaft { enabled = true; sun_dir = (0, -0.5, 1); }';
  const inward = 'sun_shaft { enabled = true; sun_dir = (0, -0.5, -1); }';
  for (const [shaft, rotate, expected, apron, facade, sole] of [
    ['sun_shaft { enabled = true; sun_dir = (1, -0.5, 0); }', false, 1],
    ['sun_shaft { enabled = false; sun_dir = (1, -0.5, 0); }', false, 0],
    ['sun_shaft { enabled = false; sun_dir = (1, -0.5, 0); }', false, 0, court],
    ['sun_shaft { enabled = true; sun_dir = (1, -0.5, 0); }', false, 1, court, 'court.north'],
    [inward, false, 1, court, 'hall.south', true],
    [inward, false, 1, court, 'court.north', true],
    [outward, false, 0, court, 'hall.south', true],
    [outward, false, 0, court, 'court.north', true],
    ['sun_shaft { enabled = true; sun_dir = (1, -0.5, 0); }', true, 1],
    ['sun_shaft { enabled = true; sun_dir = (-1, -0.5, 0); }', true, 0],
  ] as const) {
    const body = rotate
      ? `prefab unit { ${room(shaft)} } place unit { at = (8b, 0b, 8b); rotate = 90; }`
      : room(shaft, apron, facade, sole);
    const door = sole
      ? ''
      : 'door = oak_door(facing = south, half = lower, hinge = left, open = false);';
    const src = `ashfox 1\nstructure shaft_probe { size = (18b, 8b, 18b); palette { wall = stone_bricks; floor = oak_planks; glass = glass_pane; ${door} } ${body} }`;
    const compiled = compileStructureUnits(
      testStructureCatalog,
      'shaft_probe.ashfox',
      new Map([['shaft_probe.ashfox', parseStructureSource(src, 'shaft_probe.ashfox')]]),
      {},
      (_o, spec) => spec,
    );
    if (apron) {
      assert.deepEqual(
        compiled.playableMeta.zones.map((z) => z.enclosed),
        [false, true],
      );
      const rooms = compiled.grid.roomRecords!;
      assert.deepEqual(
        rooms.map((r) => r.id),
        ['shaft_probe/ground/hall'],
      );
      assert.deepEqual(rooms[0]!.adjacent, []);
      if (sole)
        assert.equal(
          compiled.grid.openings[0]!.aperture,
          'shaft_probe/ground/hall/south_window_3_2_7',
        );
      assert.equal(rooms[0]!.openings.find((o) => o.side === 'south')!.beyond, 'exterior');
    }
    assert.equal(compiled.grid.interiors![0]!.audit.metrics.sunlit_opening_count, expected);
  }
};

registerTest(
  testInteriorLayoutsInGlb('root').then((products) => {
    testSunShaftOpenings();
    // Both SDKs start the fireplace and pendant from the placement's GLB extras.
    const hall = products.find((p) => p.kind === 'structure' && p.entry.entryName === 'kiln_hall');
    assert.ok(hall?.kind === 'structure');
    const gallery = hall.structure.grid.interiors![0]!;
    assert.ok(gallery.custom_mounts.some((mount) => mount.id === 'slip_jug:0'));
    assert.equal(gallery.audit.metrics.blocked_opening_count, 0);
    const doc = parseGlbJson(buildStructureGlbBytes(hall.structure, { includeLods: false }));
    const clips = new Set<number>();
    for (const node of doc.nodes) {
      const prop = (node.extras as { ashfoxProp?: Playback })?.ashfoxProp;
      if (!prop) continue;
      const animation = doc.animations?.[prop.clip];
      assert.ok(animation && prop.looping && prop.duration > 0);
      const { extras } = animation as typeof animation & Timing;
      assert.equal(extras.ashfoxDurationSeconds, prop.duration);
      assert.equal(extras.ashfoxLoop, 'loop');
      const joints = new Set(node.children);
      for (const i of joints) doc.nodes[i]!.children?.forEach((child) => joints.add(child));
      assert.ok(
        animation.channels.some(({ target }) => joints.has(target.node)),
        node.name,
      );
      clips.add(prop.clip);
    }
    assert.equal(clips.size, 2, 'fireplace and pendant must play independently');
  }),
);
