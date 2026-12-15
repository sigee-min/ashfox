import assert from 'node:assert/strict';
import { StructureInputError, parseStructureSource } from '../../src/index';

const FILE = 'hall.ashfox';

const structureSource = (version: string, interior: string): string => `ashfox 1
structure hall {
  size = (8b, 8b, 8b);
  ${version}
  set { at = (0b, 0b, 0b); block = stone; }
  set { at = (1b, 0b, 0b); block = oak_planks; }
  room main {
    from = (0b, 0b); size = (7b, 7b);
    interior {
      ${interior}
    }
  }
}
`;

const expectDuplicate = (source: string, name: string, second: string): void => {
  assert.throws(
    () => parseStructureSource(source, FILE),
    (error: unknown) => {
      assert.ok(error instanceof StructureInputError);
      assert.equal(error.detail.code, 'structure.syntax');
      assert.equal(error.detail.file, FILE);
      assert.equal(error.detail.expected, `single ${name}`);
      assert.equal(error.detail.actual, name);
      assert.equal(error.detail.span?.start.offset, source.lastIndexOf(second));
      return true;
    },
  );
};

assert.equal(parseStructureSource(structureSource('', ''), FILE).dataVersion, 3955);
const parseVersion = (body: string) =>
  parseStructureSource(structureSource('outputs { ' + body + ' }', ''), FILE);
assert.equal(parseVersion('java_structure data_version = 0;').dataVersion, 0);
for (const first of [0, 3955]) {
  assert.throws(
    () => parseVersion('java_structure data_version = ' + first + ' data_version = 4000;'),
    /Duplicate output attribute/,
  );
  assert.throws(
    () =>
      parseVersion(
        'java_structure data_version = ' + first + '; java_structure data_version = 4000;',
      ),
    /Duplicate java_structure/,
  );
}
assert.throws(() => parseVersion('glb data_version = 1;'), /requires java_structure/);
assert.throws(() => parseVersion('java_structure data_version = 1.5;'), /integer data_version/);
assert.throws(
  () => parseStructureSource(structureSource('data_version = 1;', ''), FILE),
  StructureInputError,
);

const singletons = [
  ['dna', 'dna { arch = rustic; }', 'dna { arch = modern; }'],
  ['architecture', 'architecture {}', 'architecture { floor_pattern = plank; }'],
  ['lighting', 'lighting {}', 'lighting { contact_ao_strength = 0.4; }'],
  ['sun_shaft', 'sun_shaft { enabled = false; }', 'sun_shaft { enabled = true; }'],
] as const;
for (const [name, first, second] of singletons) {
  expectDuplicate(structureSource('', `${first}\n      ${second}`), name, second);
}

const accepted = parseStructureSource(
  structureSource(
    'outputs { java_structure data_version = 4000; }',
    `
      dna { arch = rustic; }
      architecture { floor_pattern = plank; }
      lighting { contact_ao_strength = 0.4; }
      sun_shaft { enabled = false; }
      platform west_dais { height = 0.25b; }
      platform east_dais { height = 0.5b; }
      wall_line west_group { on = west; }
      wall_line east_group { on = east; }
      place west_table { asset = desk; facing = east; }
      place east_table { asset = desk; facing = west; }
      drapery curtains { on = west; }
      drapery curtains { on = east; }
      story tavern_meal { on = west_table; }
      story tavern_meal { on = east_table; }
    `,
  ),
  FILE,
);
assert.equal(accepted.dataVersion, 4000);
assert.deepEqual(
  accepted.ops.map((op) => op.op),
  ['set', 'set', 'room'],
);
const room = accepted.ops[2];
assert.ok(room?.op === 'room' && room.interior);
const { interior } = room;
assert.deepEqual(interior.dna, { arch: 'rustic' });
assert.deepEqual(interior.architecture, { floor_pattern: 'plank' });
assert.deepEqual(interior.lighting, { contact_ao_strength: 0.4 });
assert.deepEqual(interior.sunShaft, { enabled: false });
assert.deepEqual(
  interior.volumes.map((volume) => volume.id),
  ['west_dais', 'east_dais'],
);
assert.deepEqual(
  interior.groups.map((group) => group.id),
  ['west_group', 'east_group'],
);
assert.deepEqual(
  interior.props.map((prop) => prop.id),
  ['west_table', 'east_table'],
);
assert.equal(interior.draperies.length, 2);
assert.deepEqual(
  interior.stories.map((story) => story.on_target),
  ['west_table', 'east_table'],
);
