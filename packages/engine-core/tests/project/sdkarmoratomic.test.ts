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

func verify_writes(mat, required):
    var writes = mat.get_meta("writes", [])
    for key in required:
        assert(writes.has(key), key)
    for key in writes:
        assert(writes.count(key) == 1, key)
    mat.remove_meta("writes")

func run() -> void:
    var runtime := AshfoxRuntime.new()
    root.add_child(runtime)
    var data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://world.json"))
    var world := runtime.load_world_from_dict(data)
    var layer := {"surfaceClass":"glass", "variation":"rot4", "borderLayer":-1}
    var atlas := {"layers":[layer,layer], "rects":[[0,0,0.5,1],[0.5,0,0.5,1]]}
    var doc := {
        "meshes":[{"primitives":[{"material":0, "attributes":{"_SKY_EDGE":0,"_LIGHT_ST":1,"_POM_BOUNDS":2}}]}],
        "materials":[{"extras":{"ashfoxTerrainArray":atlas}}],
        "accessors":[{"bufferView":0,"componentType":5121,"count":3,"type":"VEC4","normalized":true},
                     {"bufferView":1,"componentType":5121,"count":3,"type":"VEC4"},
                     {"bufferView":2,"componentType":5123,"count":3,"type":"VEC4","normalized":true}],
        "bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":12},{"buffer":0,"byteOffset":12,"byteLength":12},{"buffer":0,"byteOffset":24,"byteLength":24}]
    }
    var raw := PackedByteArray([255,128,3,4,255,128,3,4,255,128,3,4,5,6,7,8,5,6,7,8,5,6,7,8])
    for i in 3:
        raw.append_array(PackedByteArray([0,128,0,0,255,255,255,255]))
    for role in ["terrain","structure"]:
        var node := MeshInstance3D.new()
        var arrays := []
        arrays.resize(Mesh.ARRAY_MAX)
        arrays[Mesh.ARRAY_VERTEX] = PackedVector3Array([Vector3.ZERO,Vector3.RIGHT,Vector3.UP])
        var mesh := ArrayMesh.new()
        mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,arrays)
        var base_mat := StandardMaterial3D.new()
        mesh.surface_set_material(0,base_mat)
        node.mesh = mesh
        assert(AshfoxRuntime.AshfoxWorldBatch._bind_sky_exposure_on_mesh_instance(node,doc,raw,0))
        assert(node.mesh.get_surface_count() == 1)
        var streams := node.mesh.surface_get_arrays(0)
        assert(is_equal_approx(streams[Mesh.ARRAY_CUSTOM1][2],3.0/255.0) and is_equal_approx(streams[Mesh.ARRAY_CUSTOM1][3],4.0/255.0))
        assert(streams[Mesh.ARRAY_CUSTOM2] == PackedFloat32Array([2,2,2]))
        assert(streams[Mesh.ARRAY_CUSTOM3][2] == 7 and streams[Mesh.ARRAY_CUSTOM3][3] == 8)
        world._bind_lit_surface(node,0,role,base_mat,world._static_materials)
        var sm := node.get_surface_override_material(0) as ShaderMaterial
        assert(not sm.shader.get_shader_uniform_list().is_empty())
        assert(sm.get_shader_parameter("surfaceLayers")[1].x == 1.0)
        assert(sm.get_shader_parameter("surfaceRects")[1].x == 0.5)
        for tier in ["mobile","high"]:
            assert(world.set_quality(tier))
            assert(sm.get_shader_parameter("surfaceQuality") == Vector2(16,1) if tier == "high" else sm.get_shader_parameter("surfaceQuality") == Vector2.ZERO)
        node.free()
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
    verify_receivers(world, data, template, meshes)
    verify_streamed_writes(world)
    world.dispose()
    assert(world._bound_crowds.is_empty() and world._bound_actors.is_empty())
    runtime.queue_free()
    print("CAVE_WATER_OK")
    quit()

func verify_streamed_writes(world):
    var prior = world._flora_mats.size()
    for cycle in range(4):
        var source := StandardMaterial3D.new()
        var receivers := []
        for x in [0, 1]:
            var chunk := Node3D.new()
            for copy in range(2):
                var mi := MeshInstance3D.new()
                mi.set_meta("extras", {"ashfoxRole": "flora_ground"})
                mi.mesh = BoxMesh.new()
                mi.mesh.material = source
                chunk.add_child(mi)
            world.register_chunk(x, 1, chunk)
            for child in range(2):
                receivers.append(chunk.get_child(child).get_active_material(0))
        var mat = receivers[0]
        assert(mat is ShaderMaterial and receivers.count(mat) == 4)
        assert(world._flora_mats.size() == prior + 1)
        for remaining in [2, 1, 0]:
            if remaining < 2:
                world.unload_chunk(remaining, 1)
            mat.set_meta("writes", [])
            world._push_flora_param("sun_dir", Vector3.UP)
            world.set_wetness({"surfaceWetness": 0.4})
            if remaining > 0:
                verify_writes(mat, ["sun_dir", "uAshfoxSurfaceWetness"])
            else:
                assert(mat.get_meta("writes").is_empty())
        assert(world._flora_mats.size() == prior)

func verify_receivers(world, data, template, meshes):
    var actor := AshfoxActor.new()
    world.root.add_child(actor)
    var mesh := MeshInstance3D.new()
    mesh.mesh = BoxMesh.new()
    mesh.material_override = StandardMaterial3D.new()
    actor.add_child(mesh)
    world.bind_actor(actor)
    var skin := ShaderMaterial.new()
    var crowd := AshfoxRuntime.CrowdHandle.new(MultiMeshInstance3D.new(), skin, [skin], null, {})
    world.bind_crowd(crowd)
    world.unbind_actor(actor)
    world.unbind_crowd(crowd)
    world.bind_actor(actor)
    world.bind_crowd(crowd)
    var wet := ["uAshfoxRainIntensity","uAshfoxSurfaceWetness","uAshfoxPuddleCoverage","uAshfoxRippleTime","shore_map","shore_bounds","shore_range"]
    assert(world._shore_tex != null and not data.water.is_empty())
    for bodies in [data.water, []]:
        world.manifest.water = bodies
        world.set_water_material(template)
        var active = world._water_shader_mats
        assert(active.size() == 2)
        for mat in active:
            verify_writes(mat, wet + ["water_time", "uWaterCausticOctaves"])
        active.insert(0, null)
        world.update_water(0.1)
        assert(active.size() == 2)
        for mat in active:
            verify_writes(mat, ["water_time"])
        var state = {"rainIntensity": 0.6, "surfaceWetness": 0.5, "puddleCoverage": 0.3}
        for look in [{}, data.atmosphere]:
            world._look = look
            for change in [world.set_weather.bind("rain"), world.update_wetness.bind(0.1), world.set_wetness.bind(state)]:
                skin.set_meta("writes", [])
                mesh.material_override.set_meta("writes", [])
                change.call()
                for mat in active + [skin, mesh.material_override]:
                    verify_writes(mat, wet)
                assert(not template.has_meta("writes"))
            var values = wet.map(func(key): return mesh.material_override.get_shader_parameter(key))
            assert(values == [0.6, 0.5, 0.3, world._wet_ripple_time, world._shore_tex, world._shore_bounds, world._shore_range])
            print("water=", bodies.size(), " look=", not look.is_empty(), " receivers=", active.size()+2, " writes/uniform=1 template=0")
    world.unload_chunk(0, 0)
    assert(world._water_shader_mats.size() == 1)
    meshes[1].free()
    world.set_water_material(template)
    assert(world._water_meshes.is_empty() and world._water_shader_mats.is_empty())
`;

function runGodot(godot: string, project: string, script: string) {
  const args = [
    '--headless',
    '--path',
    project,
    '--script',
    'res://' + script,
    '--quit-after',
    '150',
  ];
  const output = nativeCommand(godot, args);
  assert.doesNotMatch(output, /SCRIPT ERROR|Failed to load script/);
  return output;
}

const checkCaveWater = (project: string, godot: string): void => {
  const caves = [
    { entrance: [1, 2, 3], openings: [{ position: [1, 2, 3], radius: 4 }] },
    { entrance: [-8, 0, 9], openings: [{ position: [-8, 0, 9], radius: 5 }] },
  ];
  write(project, 'world.json', JSON.stringify({ ...wetFixture().manifest, caves }));
  // Count actual writes in this temporary generated project only.
  const file = path.join(project, 'ashfox_runtime.gd');
  const runtime = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(
    file,
    runtime.replace(
      /^(\t+)(sm|mat|m|item|shader_mat)\.set_shader_parameter\(([^,]+),/gm,
      '$1$2.set_meta("writes", $2.get_meta("writes", []) + [$3])\n$&',
    ),
  );
  write(project, 'cave.gd', caveWaterScript);
  const output = runGodot(godot, project, 'cave.gd');
  assert.match(output, /CAVE_WATER_OK/);
  const counts = output.match(/^water=.*$/gm) ?? [];
  assert.equal(counts.length, 4);
  console.log(counts.join('\n'));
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
    write(project, 'manifest.json', manifest);
    const imported = nativeCommand(godot, [
      '--headless',
      '--editor',
      '--path',
      project,
      '--import',
      '--quit',
    ]);
    assert.doesNotMatch(imported, /SCRIPT ERROR|Failed to load script/);
    const output = runGodot(godot, project, 'armor.gd');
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
  write(project, 'Assets/Tests/manifest.json', manifest);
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
