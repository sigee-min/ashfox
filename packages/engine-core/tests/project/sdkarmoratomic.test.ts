import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateRuntimeSdk } from '../../src';
import { wetFixture } from '../support/nativewire/wetfixture';
import { gameWireFixture } from '../support/gamewire';

// Run against the actual emitted SDKs, not a TypeScript port of their algorithms.
// Set ASHFOX_GODOT_PATH and ASHFOX_UNITY_PATH to installed Godot 4 / licensed Unity 6
// executables. Native editors are optional dependencies of the engine-core test suite.
const fixtureDir = path.join(__dirname, 'fixtures', 'sdkarmor');
const manifest = JSON.stringify(
  gameWireFixture([{ id: 'item', kind: 'model', model: 'models/item.glb' }]),
);

const write = (root: string, file: string, content: string): void => {
  const dest = path.join(root, file);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content);
};

const emit = (dir: string, target: 'godot@v4' | 'unity@v6'): void => {
  for (const file of generateRuntimeSdk(target)) write(dir, file.fileName, file.content);
};

const nativeCommand = (executable: string, args: string[]): string => {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    timeout: 840_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const output = result.stdout + result.stderr;
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable} ${args.join(' ')}\n${output}`);
  return output;
};

const withProject = (run: (project: string) => void): void => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-armor-'));
  try {
    run(project);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
};

const onPath = (...names: string[]): string | undefined => {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const name of names) {
      const candidate = path.resolve(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return undefined;
};

const godot = process.env.ASHFOX_GODOT_PATH || onPath('godot4', 'godot', 'godot.exe');
if (godot) {
  withProject((project) => {
    emit(project, 'godot@v4');
    write(
      project,
      'project.godot',
      'config_version=5\n[application]\nconfig/name="Ashfox Native Armor Tests"\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    );
    fs.copyFileSync(path.join(fixtureDir, 'armor.gd'), path.join(project, 'armor.gd'));
    write(project, 'assets.json', manifest);
    const imported = nativeCommand(godot, [
      '--headless',
      '--editor',
      '--path',
      project,
      '--import',
      '--quit',
    ]);
    assert.doesNotMatch(imported, /SCRIPT ERROR|Failed to load script/);
    const output = nativeCommand(godot, [
      '--headless',
      '--path',
      project,
      '--script',
      'res://armor.gd',
      '--quit-after',
      '150',
    ]);
    assert.doesNotMatch(output, /SCRIPT ERROR|Failed to load script/);
    assert.match(output, /ASHFOX_NATIVE_ARMOR_OK/);
    console.log('Godot native armor replacement passed');
  });
} else {
  console.log('Godot native armor replacement skipped (set ASHFOX_GODOT_PATH)');
}

const prepareUnityProject = (project: string): void => {
  emit(path.join(project, 'Assets', 'Ashfox'), 'unity@v6');
  write(project, 'Assets/Ashfox/AshfoxRuntime.asmdef', JSON.stringify({ name: 'AshfoxRuntime' }));
  write(
    project,
    'Assets/Tests/ArmorTests.asmdef',
    JSON.stringify({
      name: 'AshfoxArmorTests',
      references: ['AshfoxRuntime'],
      optionalUnityReferences: ['TestAssemblies'],
    }),
  );
  fs.copyFileSync(
    path.join(fixtureDir, 'ArmorTests.cs'),
    path.join(project, 'Assets/Tests/ArmorTests.cs'),
  );
  write(project, 'Assets/Tests/assets.json', manifest);
  write(project, 'Assets/Tests/world.json', JSON.stringify(wetFixture().manifest));
  const modules = [
    'animation',
    'audio',
    'imageconversion',
    'jsonserialize',
    'physics',
    'terrain',
    'terrainphysics',
    'unitywebrequest',
    'unitywebrequestaudio',
    'unitywebrequesttexture',
  ];
  write(
    project,
    'Packages/manifest.json',
    JSON.stringify({
      dependencies: {
        'com.unity.test-framework': '1.4.5',
        ...Object.fromEntries(modules.map((name) => [`com.unity.modules.${name}`, '1.0.0'])),
      },
    }),
  );
  write(project, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.0.0f1\n');
};

const unity = process.env.ASHFOX_UNITY_PATH || onPath('Unity', 'unity', 'Unity.exe');
if (unity) {
  withProject((project) => {
    prepareUnityProject(project);
    const results = path.join(project, 'results.xml');
    nativeCommand(unity, [
      '-batchmode',
      '-nographics',
      '-projectPath',
      project,
      '-runTests',
      '-testPlatform',
      'PlayMode',
      '-testFilter',
      'ArmorTests',
      '-testResults',
      results,
      '-logFile',
      '-',
    ]);
    const xml = fs.readFileSync(results, 'utf8');
    assert.match(xml, /<test-run\b[^>]*\bresult="Passed"/);
    for (const test of [
      'RejectsMalformedArmorReplacement',
      'RejectsMalformedSpawnWithoutUntrackedClone',
    ]) {
      assert.match(
        xml,
        new RegExp(`<test-case\\b(?=[^>]*\\bname="${test}")(?=[^>]*\\bresult="Passed")`),
      );
    }
    console.log('Unity native armor replacement and spawn rejection passed');
  });
} else {
  console.log('Unity native armor tests skipped (set ASHFOX_UNITY_PATH)');
}
