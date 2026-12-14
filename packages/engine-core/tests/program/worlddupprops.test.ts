import assert from 'node:assert/strict';
import { WorldInputError, parseWorldSource } from '../../src/project/world';

const wrapWorld = (bodyLines: readonly string[]): string =>
  [
    'ashfox 1',
    'world probe {',
    '  outputs = [glb];',
    '  terrain { size = 256u; chunk_size = 64u; chunk_quads = 32; seed = 7; }',
    ...bodyLines,
    '}',
    '',
  ].join('\n');

interface DuplicateCase {
  readonly label: string;
  readonly source: string;
  readonly key: string;
  readonly line: number;
  readonly column: number;
}

const DUPLICATE_CASES: readonly DuplicateCase[] = [
  {
    label: 'look (splitBlockSubBlocks)',
    source: wrapWorld(['  look {', '    fog_density = 0.001;', '    fog_density = 0.2;', '  }']),
    key: 'fog_density',
    line: 7,
    column: 5,
  },
  {
    label: 'scatter (splitBlockSubBlocks)',
    source: wrapWorld([
      '  scatter pines {',
      '    asset = pine;',
      '    density = 0.05;',
      '    density = 0.25;',
      '  }',
    ]),
    key: 'density',
    line: 8,
    column: 5,
  },
  {
    label: 'zone (splitBlockSubBlocks)',
    source: wrapWorld([
      '  zone north_wilds {',
      '    bounds = ((-40, -40), (40, 40));',
      '    danger = 1;',
      '    danger = 3;',
      '  }',
    ]),
    key: 'danger',
    line: 8,
    column: 5,
  },
  {
    label: 'cave (splitCaveBody)',
    source: wrapWorld([
      '  cave hollow {',
      '    entrance = (0, 0);',
      '    exit = (32, 0);',
      '    radius = 3.5;',
      '    radius = 5.0;',
      '  }',
    ]),
    key: 'radius',
    line: 9,
    column: 5,
  },
  {
    label: 'settlement (applySettlementStmt)',
    source: wrapWorld([
      '  settlement oakford {',
      '    at = (0, 0);',
      '    radius = 28;',
      '    radius = 44;',
      '  }',
    ]),
    key: 'radius',
    line: 8,
    column: 5,
  },
  {
    label: 'encounter (parseEncounterBlock)',
    source: wrapWorld([
      '  zone north_wilds {',
      '    bounds = ((-40, -40), (40, 40));',
      '    encounter {',
      '      cooldown = 20;',
      '      cooldown = 45;',
      '    }',
      '  }',
    ]),
    key: 'cooldown',
    line: 9,
    column: 7,
  },
  {
    label: 'terrain (splitTerrainSubBlocks)',
    source: [
      'ashfox 1',
      'world probe {',
      '  outputs = [glb];',
      '  terrain {',
      '    size = 256u;',
      '    chunk_size = 64u;',
      '    seed = 7;',
      '    seed = 9;',
      '  }',
      '}',
      '',
    ].join('\n'),
    key: 'seed',
    line: 8,
    column: 5,
  },
  {
    label: 'region',
    source: wrapWorld([
      '  region ridge {',
      '    landform = continent;',
      '    at = (0, 0);',
      '    radius = 80;',
      '    radius = 96;',
      '  }',
    ]),
    key: 'radius',
    line: 9,
    column: 5,
  },
  {
    label: 'clouds sub-block',
    source: wrapWorld([
      '  look {',
      '    clouds {',
      '      coverage = 0.3;',
      '      coverage = 0.7;',
      '    }',
      '  }',
    ]),
    key: 'coverage',
    line: 8,
    column: 7,
  },
];

for (const testCase of DUPLICATE_CASES) {
  assert.throws(
    () => parseWorldSource(testCase.source, 'probe.ashfox'),
    (error: unknown) => {
      assert.ok(error instanceof WorldInputError, `${testCase.label}: expected WorldInputError`);
      assert.equal(error.detail.code, 'world.syntax', testCase.label);
      assert.equal(error.detail.expected, `unique property "${testCase.key}"`, testCase.label);
      assert.equal(error.detail.actual, testCase.key, testCase.label);
      assert.equal(error.detail.span?.start.line, testCase.line, testCase.label);
      assert.equal(error.diagnostics[0]?.location?.line, testCase.line, testCase.label);
      assert.equal(error.diagnostics[0]?.location?.column, testCase.column, testCase.label);
      return true;
    },
    testCase.label,
  );
}

// Valid single assignments across every collector preserve existing parsed values.
const validWorld = parseWorldSource(
  wrapWorld([
    '  look {',
    '    preset = sunlit_voxel;',
    '    fog_density = 0.004;',
    '    clouds { coverage = 0.45; }',
    '  }',
    '  region ridge {',
    '    landform = continent;',
    '    at = (0, 0);',
    '    radius = 80;',
    '  }',
    '  settlement oakford {',
    '    at = (12, -8);',
    '    radius = 32;',
    '  }',
    '  scatter pines {',
    '    asset = pine;',
    '    density = 0.12;',
    '  }',
    '  cave hollow {',
    '    entrance = (0, 0);',
    '    exit = (32, 0);',
    '    radius = 4.25;',
    '  }',
    '  zone north_wilds {',
    '    bounds = ((-40, -40), (40, 40));',
    '    danger = 2;',
    '    encounter {',
    '      cooldown = 25;',
    '      max_active = 3;',
    '    }',
    '  }',
  ]),
  'valid.ashfox',
);

assert.equal(validWorld.terrain.seed, 7);
assert.equal(validWorld.look.fogDensity, 0.004);
assert.equal(validWorld.look.clouds?.coverage, 0.45);
assert.equal(validWorld.regions[0]?.radius, 80);
assert.equal(validWorld.settlements[0]?.radius, 32);
assert.equal(validWorld.scatters[0]?.density, 0.12);
assert.equal(validWorld.caves[0]?.radius, 4.25);
assert.equal(validWorld.zones[0]?.danger, 2);
assert.equal(validWorld.zones[0]?.encounter?.cooldown, 25);
assert.equal(validWorld.zones[0]?.encounter?.maxActive, 3);

for (const [body, field] of [
  ['region ridge { raduis = 80; }', 'radius'],
  ['settlement town { at = (0,0); flatten { elevtion = 2; } }', 'elevation'],
  ['scatter trees { cluster { spacng = 1; } }', 'spacing'],
] as const) {
  assert.throws(
    () => parseWorldSource(wrapWorld([body]), 'probe.ashfox'),
    (error: unknown) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.diagnostics[0]?.suggestions?.[0], field);
      return true;
    },
  );
}
