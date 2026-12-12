import assert from 'node:assert/strict';
import { checkTerrainFixtureGroup } from '../support/chunkperffixtures';

const violations = checkTerrainFixtureGroup('inline');
assert.equal(violations.length, 0, violations.join('\n'));
