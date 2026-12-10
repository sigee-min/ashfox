import assert from 'node:assert/strict';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { makeWorldSource } from './boulevardsrc';

const expectWorldError = (src: string, expectedCode: string, label: string): void => {
  assert.throws(
    () => parseWorldSource(src, 'boulevard.ashfox'),
    (err: unknown) => {
      assert.ok(err instanceof WorldInputError, `${label}: expected WorldInputError`);
      assert.equal(err.detail.code, expectedCode, `${label}: expected ${expectedCode}`);
      assert.ok(err.detail.span !== undefined, `${label}: expected source span`);
      assert.ok(err.detail.span.start.line >= 1, `${label}: expected valid line number`);
      return true;
    },
    `${label}: expected parse failure`,
  );
};

const testGrammarValidation = (): void => {
  const parsed = parseWorldSource(
    makeWorldSource(`
      from = (0, -100);
      to = (0, 100);
      lanes = 6;
      lane_width = 3.25;
      median = planted;
      median_width = 3.0;
      sidewalk_width = 5.5;
      tree_pitch = 9.0;
      crossings = [140, 60];
      frontage_setback = 2.0;
    `),
    'boulevard.ashfox',
  );
  assert.equal(parsed.boulevards.length, 1);
  assert.deepEqual(parsed.boulevards[0]!.crossings, [60, 140]);
  assert.equal(Object.isFrozen(parsed.boulevards), true);

  const invalidCases: readonly (readonly [string, string, string])[] = [
    ['from = (0, -80); to = (0, 80); lanes = 6; bogus = 1;', 'world.syntax', 'unknown key'],
    ['from = (0, -80); to = (0, 80); lanes = 6; lanes = 8;', 'world.syntax', 'duplicate key'],
    ['to = (0, 80); lanes = 6;', 'world.syntax', 'missing from'],
    ['from = (0, -80); lanes = 6;', 'world.syntax', 'missing to'],
    ['from = (0, -80); to = (0, 80);', 'world.syntax', 'missing lanes'],
    ['from = (0, 0); to = (0, 0); lanes = 6;', 'world.syntax', 'zero length'],
    ['from = (0, -80); to = (0, 80); lanes = 4;', 'world.syntax', 'lanes 4'],
    ['from = (0, -80); to = (0, 80); lanes = 7;', 'world.syntax', 'lanes 7'],
    ['from = (0, -80); to = (0, 80); lanes = 10;', 'world.syntax', 'lanes 10'],
    ['from = (0, -80); to = (0, 80); lanes = 6; median = concrete;', 'world.syntax', 'bad median'],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; median_width = 1.5;',
      'world.syntax',
      'median_width low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; median_width = 4.5;',
      'world.syntax',
      'median_width high',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; sidewalk_width = 4.5;',
      'world.syntax',
      'sidewalk low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; sidewalk_width = 6.5;',
      'world.syntax',
      'sidewalk high',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; tree_pitch = 7.5;',
      'world.syntax',
      'tree_pitch low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; tree_pitch = 10.5;',
      'world.syntax',
      'tree_pitch high',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; frontage_setback = -0.5;',
      'world.syntax',
      'setback low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; frontage_setback = 3.5;',
      'world.syntax',
      'setback high',
    ],
    ['from = (0, -80); to = (0, 80); lanes = 6; crossings = [0];', 'world.syntax', 'crossing at 0'],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; crossings = [160];',
      'world.syntax',
      'crossing at end',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; crossings = [80, 80];',
      'world.syntax',
      'dup crossing',
    ],
    ['from = (0, -200); to = (0, 80); lanes = 6;', 'world.bounds', 'out of world bounds'],
  ];
  for (const [body, code, label] of invalidCases) {
    expectWorldError(makeWorldSource(body, 256), code, label);
  }
};

testGrammarValidation();
console.log('boulevard grammar tests ok');
