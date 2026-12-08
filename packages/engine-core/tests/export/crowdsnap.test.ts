import assert from 'node:assert/strict';
import { snapshotAssetProject } from '../../src/export/pipeline/projectSnapshot';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

const CROWD_SOURCE = VALID_ASSET_SOURCE.replace(
  'settings { density = 16; forward = north; }',
  'settings { density = 16; forward = north; crowd = true; crowd_fps = 24; }',
);
assert.notEqual(CROWD_SOURCE, VALID_ASSET_SOURCE, 'Crowd fixture must change the settings.');

const crowd = exportProject(CROWD_SOURCE, 'crowd-export');
assert.equal(crowd.document.settings.crowd, true);
assert.equal(crowd.document.settings.crowdFps, 24);

// A mutable copy bypasses the sealed authority and must re-derive the same crowd document.
const mutable = { ...structuredClone(crowd), build: { ...crowd.build } };
const snapshot = snapshotAssetProject(mutable);
const sealedSnapshot = snapshotAssetProject(crowd);
assert.notEqual(snapshot.document, crowd.document);
assert.deepEqual(snapshot, sealedSnapshot);

mutable.document.settings.crowdFps = 12;
assert.throws(
  () => snapshotAssetProject(mutable),
  /document do not agree/,
  'Crowd settings remain part of the export authority check.',
);
console.log('crowd project snapshots re-derive crowd settings from the compiled model');
