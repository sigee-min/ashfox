'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

require('../../../../../../scripts/tests/tsRegister');
const { generateAllRuntimeSdks } = require('../../../../src/sdk');
const sdks = generateAllRuntimeSdks(['world.demo']);

function run(variable, probe) {
  const bin = process.env[variable];
  if (!bin) {
    console.log(`SKIP foliage import and mip readback: ${variable} is unset`);
    return;
  }
  const world = '../../../../src/export/targets/gltf/world/';
  const { buildLeafAtlasPng } = require(world + 'worldLeafTex');
  const { buildFloraAtlasPng } = require(world + 'worldFloraTex');
  const { decodePngBytesRgba } = require('../../../../src');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-foliage-'));
  try {
    fs.mkdirSync(path.join(dir, 'Assets', 'Editor'), { recursive: true });
    for (const [name, { bytes }] of [
      ['leaf', buildLeafAtlasPng()],
      ['flora', buildFloraAtlasPng()],
    ]) {
      fs.writeFileSync(path.join(dir, 'Assets', name + '.png'), bytes);
      fs.writeFileSync(path.join(dir, name + '.rgba'), decodePngBytesRgba(bytes).rgba);
    }
    probe(dir, (...args) =>
      execFileSync(bin, args, { stdio: 'inherit', cwd: dir, timeout: 300000 }),
    );
    console.log(`PASS ${variable} foliage import and mip readback`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await require('./three')(sdks.three[0].content);
  run('UNITY_EDITOR', (dir, invoke) => {
    fs.copyFileSync(
      path.join(__dirname, 'FoliageProbe.cs'),
      path.join(dir, 'Assets/Editor/FoliageProbe.cs'),
    );
    const shader = sdks.unity.find((file) => file.fileName === 'AshfoxWorldFoliageMask.shader');
    fs.writeFileSync(path.join(dir, 'Assets', shader.fileName), shader.content);
    fs.mkdirSync(path.join(dir, 'ProjectSettings'));
    invoke(
      '-batchmode',
      '-quit',
      '-projectPath',
      dir,
      '-logFile',
      '-',
      '-executeMethod',
      'FoliageProbe.Check',
    );
  });

  run('GODOT_BIN', (dir, invoke) => {
    fs.writeFileSync(path.join(dir, 'project.godot'), 'config_version=5\n');
    fs.copyFileSync(path.join(__dirname, 'probe.gd'), path.join(dir, 'probe.gd'));
    invoke('--headless', '--path', dir, '--script', 'res://probe.gd');
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
