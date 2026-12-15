import assert from 'node:assert/strict';
import { adaptProjectForExport } from '../../src/export/adapter';
import { gltfValidationTarget, validateExportTarget } from '../../src/export/pipeline/validate';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

const CROWD_SOURCE = VALID_ASSET_SOURCE.replace(
  'settings { density = 16; forward = north; }',
  'settings { density = 16; forward = north; crowd = true; crowd_fps = 24; }',
);
assert.notEqual(CROWD_SOURCE, VALID_ASSET_SOURCE, 'Crowd fixture must change the settings.');

const crowd = exportProject(CROWD_SOURCE, 'crowd-export');
const adapted = adaptProjectForExport(crowd.document, { target: 'glb', modelPath: 'crowd' });
const { document } = validateExportTarget(adapted, gltfValidationTarget);
assert.equal(document.settings.crowd, true);
assert.equal(document.settings.crowdFps, 24);
