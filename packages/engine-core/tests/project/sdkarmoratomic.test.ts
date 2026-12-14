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

const caveWaterScript = `extends SceneTree

func _initialize() -> void:
    call_deferred("run")

func run() -> void:
    var runtime := AshfoxRuntime.new()
    root.add_child(runtime)
    var data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://world.json"))
    var world := runtime.load_world_from_dict(data)
    var meshes: Array[MeshInstance3D] = []
    for cx in range(2):
        var base := StandardMaterial3D.new()
        base.resource_name = "world_water"
        base.normal_texture = ImageTexture.new()
        var plane := PlaneMesh.new()
        plane.material = base
        var mi := MeshInstance3D.new()
        mi.mesh = plane
        world.register_chunk(cx, 0, mi)
        meshes.append(mi)
    var template := ShaderMaterial.new()
    template.shader = load("res://ashfox_world_water.gdshader")
    var expected := {}
    var initial := meshes[0].get_active_material(0) as ShaderMaterial
    for key in ["sub_opening_count", "sub_openings", "sub_zone_count", "sub_zones_xz", "sub_zones_y"]:
        expected[key] = initial.get_shader_parameter(key)
    assert(expected.sub_opening_count == 2.0 and expected.sub_zone_count == 2.0)
    for values in [expected.sub_openings, expected.sub_zones_xz, expected.sub_zones_y]:
        assert(values.size() == 2)
    for replacement in [template, null]:
        var previous := meshes.map(func(mi): return mi.get_active_material(0))
        world.set_water_material(replacement)
        assert(meshes[0].get_active_material(0) != meshes[1].get_active_material(0))
        for mi in meshes:
            var active := mi.get_active_material(0) as ShaderMaterial
            assert(active != null and not previous.has(active))
            for key in expected:
                assert(active.get_shader_parameter(key) == expected[key], key)
    world.dispose()
    runtime.queue_free()
    print("CAVE_WATER_OK")
    quit()
`;

const checkCaveWater = (project: string, godot: string): void => {
  const caves = [
    { entrance: [1, 2, 3], openings: [{ position: [1, 2, 3], radius: 4 }] },
    { entrance: [-8, 0, 9], openings: [{ position: [-8, 0, 9], radius: 5 }] },
  ];
  write(project, 'world.json', JSON.stringify({ ...wetFixture().manifest, caves }));
  write(project, 'cave.gd', caveWaterScript);
  const output = nativeCommand(godot, [
    '--headless',
    '--path',
    project,
    '--script',
    'res://cave.gd',
    '--quit-after',
    '150',
  ]);
  assert.doesNotMatch(output, /SCRIPT ERROR|Failed to load script/);
  assert.match(output, /CAVE_WATER_OK/);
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
    checkCaveWater(project, godot);
    console.log('Godot native armor and cave water replacement passed');
  });
} else {
  console.log('Godot native armor and cave water replacement skipped (set ASHFOX_GODOT_PATH)');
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
