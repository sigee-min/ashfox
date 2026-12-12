import assert from 'node:assert/strict';
import { checkTerrainFixtureGroup } from '../support/chunkperffixtures';

const violations = checkTerrainFixtureGroup('thornhold');
assert.equal(violations.length, 0, violations.join('\n'));
