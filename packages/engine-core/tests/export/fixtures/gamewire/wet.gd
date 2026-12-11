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

func verify_pbr(actor: AshfoxActor, original: StandardMaterial3D) -> void:
	var mat := actor_mesh(actor).get_active_material(0) as ShaderMaterial
	check(mat != null, "PBR variant")
	if mat == null:
		return
	var uniforms := mat.shader.get_shader_uniform_list()
	check(uniforms.any(func(u): return u["name"] == "actor_emission_tex"),"actual actor shader compiled with authored PBR uniforms")
	check(mat.get_shader_parameter("albedo_tex") == original.albedo_texture, "authored albedo")
	check(mat.get_shader_parameter("actor_metallic_tex") == original.metallic_texture, "metallic texture")
	check(mat.get_shader_parameter("actor_roughness_tex") == original.roughness_texture, "roughness texture")
	check(mat.get_shader_parameter("actor_emission_tex") == original.emission_texture, "emission texture")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_emission_energy")),1.8),"emission energy")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_alpha_cutoff")),0.32),"authored alpha cutoff")
	check(int(mat.get_shader_parameter("actor_metallic_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_BLUE,"metallic channel")
	check(int(mat.get_shader_parameter("actor_roughness_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_GREEN,"roughness channel")

func verify_orm(actor: AshfoxActor, original: ORMMaterial3D) -> void:
	var mat := actor_mesh(actor).get_active_material(0) as ShaderMaterial
	check(mat != null, "ORM equipment variant")
	if mat == null:
		return
	var pixel := original.orm_texture.get_image().get_pixel(0, 0)
	check(original.metallic == 0.0 and pixel.b > 0.0, "fixture distinguishes ORM blue from inherited metallic")
	check(mat.get_shader_parameter("actor_metallic_tex") == original.orm_texture, "ORM metallic texture")
	check(mat.get_shader_parameter("actor_roughness_tex") == original.orm_texture, "ORM roughness texture")
	check(int(mat.get_shader_parameter("actor_metallic_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_BLUE, "ORM blue channel")
	check(int(mat.get_shader_parameter("actor_roughness_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_GREEN, "ORM green channel")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_metallic")) * pixel.b, pixel.b), "dry ORM metallic uses the blue sample directly")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_roughness")) * pixel.g, pixel.g), "dry ORM roughness uses the green sample directly")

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

func scatter_expected(pos: Vector3, golden: Array) -> float:
	for p in golden:
		if is_equal_approx(pos.x, float(p["x"])) and is_equal_approx(pos.z, float(p["z"])):
			return float(p["exposure"])
	check(false, "unrecognized exported instance origin")
	return -1.0

func verify_mixed(scope: Node, world: AshfoxRuntime.AshfoxWorldHandle, golden: Array) -> void:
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
				var expected := scatter_expected(pos,golden)
				check(is_equal_approx(buffer[i*16+12], expected), "scatter instance roof sample")
				visited += 1
		elif node is MeshInstance3D and world._is_instanced_scatter(node, scope):
			var expected := scatter_expected(node.global_position,golden)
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
	verify_mixed(mixed,world,data["scatterGolden"])
	for point in data["golden"]:
		var pos := Vector3(point["x"],point["y"],point["z"])
		check(is_equal_approx(world.query_wet_exposure_at(pos),float(point["exposure"])), "roof/halo golden")
	world.unload_chunk(0,1)
	await process_frame
	mixed = import_mixed()
	world.register_chunk(0,1,mixed,PackedByteArray(),PackedByteArray(),PackedByteArray(),FileAccess.get_file_as_bytes("res://mixed.bin"))
	verify_mixed(mixed,world,data["scatterGolden"])
	var shared := StandardMaterial3D.new()
	var img := Image.create(2,2,false,Image.FORMAT_RGBA8)
	img.fill(Color(0.3,0.7,0.2,0.45))
	var tex := ImageTexture.create_from_image(img)
	shared.albedo_texture = tex
	shared.metallic = 0.7
	shared.metallic_texture = tex
	shared.metallic_texture_channel = BaseMaterial3D.TEXTURE_CHANNEL_BLUE
	shared.roughness = 0.35
	shared.roughness_texture = tex
	shared.roughness_texture_channel = BaseMaterial3D.TEXTURE_CHANNEL_GREEN
	shared.emission_enabled = true
	shared.emission = Color(0.6,0.2,0.9)
	shared.emission_texture = tex
	shared.emission_energy_multiplier = 1.8
	shared.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
	shared.alpha_scissor_threshold = 0.32
	shared.cull_mode = BaseMaterial3D.CULL_DISABLED
	var scene := prefab(shared,true)
	var armor_material := shared.duplicate() as StandardMaterial3D
	armor_material.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	var armor_scene := prefab(armor_material,false)
	var a := runtime.spawn("hero",scene,world,Vector3(-4,1,8))
	var b := runtime.spawn("hero",scene,other,Vector3(-4,1,8))
	var armor_a := a.equip("chest",armor_scene,"mail")
	var armor_b := b.equip("chest",armor_scene,"mail")
	for actor in [a,b,armor_a,armor_b]:
		verify_actor(actor,0.0 if actor == a or actor == armor_a else 1.0,0.0)
		verify_pbr(actor,shared if actor == a or actor == b else armor_material)
	var orm := ORMMaterial3D.new()
	orm.orm_texture = tex
	orm.metallic = 0.0
	orm.roughness = 0.35
	var orm_actor := runtime.spawn("orm", prefab(orm, false), other, Vector3(-10, 1, 8))
	verify_actor(orm_actor, 1.0, 0.0)
	verify_orm(orm_actor, orm)
	world.set_wetness({"surfaceWetness":0.8})
	other.set_wetness({"surfaceWetness":0.4})
	runtime.update(0.01)
	for actor in [a,b,armor_a,armor_b]:
		verify_pbr(actor,shared if actor == a or actor == b else armor_material)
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
	var sh := Shader.new()
	sh.code = "shader_type spatial; uniform float uAshfoxSurfaceWetness = 0.0; uniform float entity_sky_exposure = 1.0; void fragment() { ALBEDO = vec3(1.0-uAshfoxSurfaceWetness*entity_sky_exposure); }"
	var custom := ShaderMaterial.new()
	custom.shader = sh
	custom.set_shader_parameter("uAshfoxSurfaceWetness",0.0)
	var custom_scene := prefab(custom,true)
	var ca := runtime.spawn("custom",custom_scene,world,Vector3(-4,1,8))
	var cb := runtime.spawn("custom",custom_scene,other,Vector3(-4,1,8))
	runtime.update(0.01)
	var ma := actor_mesh(ca).get_active_material(0) as ShaderMaterial
	var mb := actor_mesh(cb).get_active_material(0) as ShaderMaterial
	check(ma != custom and mb != custom and ma != mb,"shared ShaderMaterial cloned per entity")
	check(is_equal_approx(float(ma.get_shader_parameter("uAshfoxSurfaceWetness")),0.8),"first custom world")
	check(is_equal_approx(float(mb.get_shader_parameter("uAshfoxSurfaceWetness")),0.4),"second custom world")
	check(is_equal_approx(float(ma.get_shader_parameter("entity_sky_exposure")),0.0),"custom shader actually receives dry exposure")
	check(is_equal_approx(float(mb.get_shader_parameter("entity_sky_exposure")),1.0),"custom shader actually receives open exposure")
	check(is_equal_approx(float(custom.get_shader_parameter("uAshfoxSurfaceWetness")),0.0),"custom template stays dry")
	runtime.update(0.01)
	check(actor_mesh(ca).get_active_material(0) == ma and actor_mesh(cb).get_active_material(0) == mb,"custom variants reused")
	var disposed_variant: WeakRef = weakref(ma)
	ma = null
	ca.queue_free()
	await process_frame
	runtime.update(0.01)
	check(disposed_variant.get_ref() == null and actor_mesh(cb).get_active_material(0) == mb,"disposed entity releases only its material variant")
	var inst_shader := Shader.new()
	inst_shader.code = "shader_type spatial; uniform float uAshfoxSurfaceWetness = 0.0; instance uniform float entity_sky_exposure = 1.0; void fragment() { ALBEDO = vec3(1.0-uAshfoxSurfaceWetness*entity_sky_exposure); }"
	var inst_template := ShaderMaterial.new()
	inst_template.shader = inst_shader
	inst_template.set_shader_parameter("uAshfoxSurfaceWetness",0.0)
	var inst_scene := prefab(inst_template,true)
	var ia := runtime.spawn("instance_shader",inst_scene,world,Vector3(-4,1,8))
	var ib := runtime.spawn("instance_shader",inst_scene,other,Vector3(-4,1,8))
	runtime.update(0.01)
	verify_actor(ia,0.0,0.8)
	verify_actor(ib,1.0,0.4)
	check(actor_mesh(ia).get_active_material(0) != actor_mesh(ib).get_active_material(0),"instance-uniform ShaderMaterial variants isolated")
	check(is_equal_approx(float(inst_template.get_shader_parameter("uAshfoxSurfaceWetness")),0.0),"instance-uniform template unchanged")
	var unsupported_shader := Shader.new()
	unsupported_shader.code = "shader_type spatial; uniform float uAshfoxSurfaceWetness = 0.0; void fragment() { ALBEDO = vec3(uAshfoxSurfaceWetness); }"
	var unsupported := ShaderMaterial.new()
	unsupported.shader = unsupported_shader
	unsupported.set_shader_parameter("uAshfoxSurfaceWetness",0.13)
	var rejected := runtime.spawn("unsupported",prefab(unsupported,false),world,Vector3(-4,1,8))
	runtime.update(0.01)
	check(actor_mesh(rejected).get_active_material(0) == unsupported and is_equal_approx(float(unsupported.get_shader_parameter("uAshfoxSurfaceWetness")),0.13),"unsupported custom ABI is explicitly left untouched")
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
