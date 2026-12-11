extends SceneTree

var failures := 0

func _initialize() -> void:
	call_deferred("_run")

func check(condition: bool, label: String) -> void:
	if not condition:
		failures += 1
		push_error("native wet binding: " + label)

func prefab(mat: Material, socket: bool) -> PackedScene:
	var host := Node3D.new()
	var mi := MeshInstance3D.new()
	var box := BoxMesh.new()
	box.material = mat
	mi.mesh = box
	host.add_child(mi)
	mi.owner = host
	if socket:
		var anchor := Node3D.new()
		anchor.name = "anchor_chest"
		host.add_child(anchor)
		anchor.owner = host
	var scene := PackedScene.new()
	check(scene.pack(host) == OK, "packed prefab")
	host.free()
	return scene

func actor_mesh(actor: AshfoxActor) -> MeshInstance3D:
	return actor.get_child(0).get_child(0) as MeshInstance3D

func verify_actor(actor: AshfoxActor, exposure: float, rain: float) -> void:
	var mesh := actor_mesh(actor)
	var mat := mesh.get_active_material(0)
	check(mat is ShaderMaterial, "actor bound actual imported material")
	if mat is ShaderMaterial:
		check(is_equal_approx(float(mat.get_shader_parameter("uAshfoxSurfaceWetness")), rain), "owning-world wetness")
		check(is_equal_approx(float(mesh.get_instance_shader_parameter("entity_sky_exposure")), exposure), "actor/equipment roof exposure")

func import_mixed() -> Node3D:
	var gltf := GLTFDocument.new()
	var state := GLTFState.new()
	var bytes := FileAccess.get_file_as_bytes("res://mixed.bin")
	# Godot 4.5's stock importer does not declare support for these GLB extensions.
	# It can decode the base meshes; the Ashfox registration receives the unchanged
	# original GLB and builds the instance buffers from exported TRS.
	var json_size: int = bytes.decode_u32(12)
	var doc: Dictionary = JSON.parse_string(bytes.slice(20,20+json_size).get_string_from_utf8())
	doc.erase("extensionsRequired")
	var json: PackedByteArray = JSON.stringify(doc).to_utf8_buffer()
	while json.size() % 4 != 0:
		json.append(32)
	var projected := bytes.slice(0,20)
	projected.append_array(json)
	projected.append_array(bytes.slice(20+json_size))
	projected.encode_u32(8,projected.size())
	projected.encode_u32(12,json.size())
	check(gltf.append_from_buffer(projected,"res://",state) == OK, "actual exported GLB base mesh import")
	return gltf.generate_scene(state)

func verify_mixed(scope: Node, world: AshfoxRuntime.AshfoxWorldHandle) -> void:
	var water := scope.find_child("mixed_water", true, false) as MeshInstance3D
	if water == null and scope.name == "mixed_water":
		water = scope as MeshInstance3D
	check(water != null and water.mesh.get_surface_count() == 2, "actual mixed water mesh")
	if water != null:
		check(water.get_active_material(0) is ShaderMaterial and water.get_active_material(1) is ShaderMaterial,"both water surfaces use native water shader")
		check(is_equal_approx(float(water.get_instance_shader_parameter("has_sky_exposure")),1.0),"mixed mask shader enabled")
		for s in range(2):
			var values: PackedFloat32Array = water.mesh.surface_get_arrays(s)[Mesh.ARRAY_CUSTOM0]
			check(values.size() == water.mesh.surface_get_array_len(s), "per-surface vertex count")
			for val in values:
				check(is_equal_approx(val, 0.0 if s == 0 else -1.0), "mixed channel present/fallback")
	var stack: Array = [scope]
	var visited := 0
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		if node is MultiMeshInstance3D:
			var mm: MultiMesh = node.multimesh
			check(mm.use_custom_data, "instanced scatter has runtime exposure buffer")
			check(node.material_override is ShaderMaterial and node.get_instance_shader_parameter("scatter_instance_buffer") == true,"scatter consumes upload buffer in shader")
			var buffer: PackedFloat32Array = node.get_meta("ashfox_scatter_buffer")
			check(buffer.size() == mm.instance_count * 16,"actual upload buffer size")
			for i in range(mm.instance_count):
				var pos: Vector3 = node.to_global(Vector3(buffer[i*16+3],buffer[i*16+7],buffer[i*16+11]))
				var expected: float = 0.0 if pos.x > -8.0 else 1.0
				check(is_equal_approx(buffer[i*16+12], expected), "scatter instance roof sample")
				visited += 1
		elif node is MeshInstance3D and world._is_instanced_scatter(node, scope):
			var expected: float = 0.0 if node.global_position.x > -8.0 else 1.0
			check(is_equal_approx(float(node.get_instance_shader_parameter("entity_sky_exposure")), expected), "expanded native scatter instance roof sample")
			visited += 1
		for child in node.get_children():
			stack.append(child)
	check(visited == 36, "all three LODs bind all twelve instances")

func _run() -> void:
	var data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://wet.json"))
	var runtime := AshfoxRuntime.new()
	root.add_child(runtime)
	var world := runtime.load_world_from_dict(data["manifest"])
	var other_doc: Dictionary = data["manifest"].duplicate(true)
	for meta in other_doc["chunks"]:
		meta["boxColliders"] = []
	var other := runtime.load_world_from_dict(other_doc)
	var water_mat := ShaderMaterial.new()
	water_mat.shader = load("res://ashfox_world_water.gdshader") as Shader
	world.set_water_material(water_mat)
	world.register_chunk(1,1,Node3D.new())
	other.register_chunk(0,1,Node3D.new())
	var mixed := import_mixed()
	world.register_chunk(0,1,mixed,PackedByteArray(),PackedByteArray(),PackedByteArray(),FileAccess.get_file_as_bytes("res://mixed.bin"))
	verify_mixed(mixed,world)
	for point in data["golden"]:
		var pos := Vector3(point["x"],point["y"],point["z"])
		check(is_equal_approx(world.query_wet_exposure_at(pos),float(point["exposure"])), "roof/halo golden")
	world.unload_chunk(0,1)
	await process_frame
	mixed = import_mixed()
	world.register_chunk(0,1,mixed,PackedByteArray(),PackedByteArray(),PackedByteArray(),FileAccess.get_file_as_bytes("res://mixed.bin"))
	verify_mixed(mixed,world)
	var shared := StandardMaterial3D.new()
	var scene := prefab(shared,true)
	var armor_scene := prefab(shared,false)
	var a := runtime.spawn("hero",scene,world,Vector3(-4,1,8))
	var b := runtime.spawn("hero",scene,other,Vector3(-4,1,8))
	world.set_wetness({"surfaceWetness":0.8})
	other.set_wetness({"surfaceWetness":0.4})
	var armor_a := a.equip("chest",armor_scene,"mail")
	var armor_b := b.equip("chest",armor_scene,"mail")
	runtime.update(0.01)
	verify_actor(a,0.0,0.8)
	verify_actor(b,1.0,0.4)
	verify_actor(armor_a,0.0,0.8)
	verify_actor(armor_b,1.0,0.4)
	a.position = Vector3(-10,1,8)
	armor_a.position = Vector3(6,0,0)
	runtime.update(0.01)
	verify_actor(a,1.0,0.8)
	verify_actor(armor_a,0.0,0.8)
	check(actor_mesh(a).get_active_material(0) != actor_mesh(b).get_active_material(0),"shared prefab materials isolated")
	check(shared is StandardMaterial3D,"borrowed prefab material unchanged")
	var translated := Node3D.new()
	runtime.add_child(translated)
	translated.position = Vector3(-4,1,8)
	var bat := PackedByteArray()
	bat.resize(24)
	var clips := {"idle":{"startRow":0,"frameCount":1,"durationSeconds":1}}
	for i in range(3):
		var crowd := runtime.create_crowd("crowd",BoxMesh.new(),bat,world,3,1,clips,translated,2)
		crowd.add(Transform3D.IDENTITY)
		crowd.add(Transform3D(Basis.IDENTITY,Vector3(-6,0,0)))
		runtime.update(0.01)
		check(is_equal_approx(crowd.get_instance_wet_exposure(0),0.0),"parented indoor crowd")
		check(is_equal_approx(crowd.get_instance_wet_exposure(1),1.0),"parented outdoor crowd")
		var mat_ref: WeakRef = weakref(crowd.material)
		crowd.dispose()
		await process_frame
		check(world._bound_crowds.is_empty() and mat_ref.get_ref()==null,"disposed crowd releases BAT material")
	runtime.dispose()
	runtime.queue_free()
	await process_frame
	if failures == 0:
		print("ASHFOX_NATIVE_WET_OK")
	quit(0 if failures == 0 else 1)
