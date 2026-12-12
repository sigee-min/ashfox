import assert from 'node:assert/strict';
import { checkTerrainFixtureGroup } from '../support/chunkperffixtures';

const violations = checkTerrainFixtureGroup('layouts');
assert.equal(violations.length, 0, violations.join('\n'));
