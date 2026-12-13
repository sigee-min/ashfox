'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compiledWorldDogfoodViolations } = require('./fitness');
const { createWorkspaceContext } = require('./workspaceContext');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-dogfood-'));
const world = 'packages/engine-core/src/export/targets/gltf/world';
const sdk = 'packages/library/sdk/three/core';
const write = (file, ...lines) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), lines.join('\n'));
};

try {
  const sky = 'new THREE.SphereGeometry(tuning.skyRadius, 256, 128)';
  const glow = 'new THREE.BoxGeometry(0.12, 0.16, 0.12)';
  const skyFile = sdk + '/worldAtmo.ts';
  const glowFile = sdk + '/worldLifeNpcs.ts';
  write(skyFile, `function createAshfoxWorldAtmosphere() { return ${sky}; }`);
  write(glowFile, `function createNpcLanterns() { return ${glow}; }`);
  write(sdk + '/light.ts', 'new THREE.PlaneGeometry(); setCell();');
  write(sdk + '/light.test.ts', 'new BoxGeometry();');
  write(world + 'Other/prop.ts', 'new THREE.CylinderGeometry();');
  write(
    world + '/safe.ts',
    '// setCell() PropBox',
    'const example = "new THREE.BoxGeometry()";',
    'type PixelSpriteAtlas = string;',
  );
  assert.deepEqual(compiledWorldDogfoodViolations(root), []);

  const grid = world + '/nested/grid.ts';
  write(grid, 'grid.setCell (1);', 'type Box = PropBox;', 'const sprites: PixelSprite32[] = [];');
  const names = [
    'BoxGeometry',
    'CylinderGeometry',
    'SphereGeometry',
    'ConeGeometry',
    'CapsuleGeometry',
  ];
  const files = [world + '/raw.ts', sdk + '/actor.js'];
  for (const file of files) {
    write(file, ...names.map((name, i) => `new ${i % 2 ? '' : 'THREE.'}${name}();`));
  }
  write(sdk + '/vehicle.ts', 'import { BoxGeometry as Body } from "three";', 'new Body();');
  write(
    skyFile,
    `function createAshfoxWorldAtmosphere() { ${sky};`,
    `${sky}; }`,
    'new THREE.ConeGeometry();',
  );
  write(glowFile, `function vehicle() { return ${glow}; }`);
  const expected = [
    ...['setCell', 'PropBox', 'PixelSprite32'].map((token, i) => ({
      file: grid,
      line: i + 1,
      token,
    })),
    ...files.flatMap((file) => names.map((token, i) => ({ file, line: i + 1, token }))),
    { file: sdk + '/vehicle.ts', line: 2, token: 'BoxGeometry' },
    { file: skyFile, line: 2, token: 'SphereGeometry' },
    { file: skyFile, line: 3, token: 'ConeGeometry' },
    { file: glowFile, line: 1, token: 'BoxGeometry' },
  ];
  assert.deepEqual(compiledWorldDogfoodViolations(root), expected);
  assert.deepEqual(compiledWorldDogfoodViolations(root, createWorkspaceContext(root)), expected);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
