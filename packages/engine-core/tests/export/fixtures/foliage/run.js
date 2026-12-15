'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { MeshoptEncoder } = require('meshoptimizer');

require('../../../../../../scripts/tests/tsRegister');
const { generateAllRuntimeSdks } = require('../../../../src/sdk');

function run(variable, files, sdk, probe) {
  const bin = process.env[variable];
  if (!bin) {
    console.log(`SKIP foliage GLB import and mip readback: ${variable} is unset`);
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-foliage-'));
  try {
    function write(name, bytes) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    }
    for (const [name, bytes] of files) write('.world/' + name, bytes);
    for (const file of sdk)
      write((variable === 'UNITY_EDITOR' ? 'Assets/' : '') + file.fileName, file.content);
    probe(dir, write, (...args) =>
      execFileSync(bin, args, { stdio: 'inherit', cwd: dir, timeout: 300000 }),
    );
    if (!fs.existsSync(path.join(dir, '.world/passed')))
      throw new Error(variable + ' probe did not complete');
    console.log(`PASS ${variable} foliage GLB import and mip readback`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function unity(dir, write, invoke) {
  // Use the host project's package versions, including glTFast and its dependencies.
  const packages = process.env.UNITY_PACKAGES;
  if (!packages)
    throw new Error(
      'Set UNITY_PACKAGES to the Packages directory of a Unity 6 project with glTFast',
    );
  for (const file of ['manifest.json', 'packages-lock.json']) {
    write('Packages/' + file, fs.readFileSync(path.join(packages, file)));
  }
  write('Assets/Editor/FoliageProbe.cs', fs.readFileSync(path.join(__dirname, 'FoliageProbe.cs')));
  fs.mkdirSync(path.join(dir, 'ProjectSettings'));
  invoke(
    '-batchmode',
    '-projectPath',
    dir,
    '-logFile',
    '-',
    '-executeMethod',
    'FoliageProbe.Check',
  );
}

function godot(dir, write, invoke) {
  write('project.godot', 'config_version=5\n');
  write('probe.gd', fs.readFileSync(path.join(__dirname, 'probe.gd')));
  invoke('--headless', '--path', dir, '--import');
  // Read back the bound ImageTexture through a real rendering driver.
  invoke('--path', dir, '--audio-driver', 'Dummy', '--script', 'res://probe.gd');
}

async function main() {
  await MeshoptEncoder.ready;
  const sdks = generateAllRuntimeSdks(['world.demo']);
  const { bundle, files } = require('./fixture')();
  require('./bindings')(sdks);
  console.log('PASS static native foliage GLB and SDK checks');
  if (process.argv.includes('--static')) return;
  await require('./three')(sdks.three[0].content, bundle);
  run('UNITY_EDITOR', files, sdks.unity, unity);
  run('GODOT_BIN', files, sdks.godot, godot);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
