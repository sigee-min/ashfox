extends RefCounted

static func population(check: Callable) -> void:
	var life: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://population.json"))
	var models := {}
	check.call(AshfoxRuntime.AshfoxLifeModels.read(life, "res://", models), "resolved population")
	check.call(models.size() == 5 and not models.wagon.has("bat") and models.elk.meta.clips.has("browse") and models.miner.meta.clips.has("work"), "population sidecars")
	for id in ["swift", "tern"]:
		check.call(models[id].meta.clips.has_all(["glide", "flap"]), "flight clips for " + id)
	for model in [null, "../bad", "elk"]:
		var bad := life.duplicate(true)
		bad.flocks[0].model = model
		check.call(not AshfoxRuntime.AshfoxLifeModels.read(bad, "res://", {}), "reject invalid or conflicting flock")
	for invalid in [{}, {"archetypes": ["miner"]}, {"residentModels": [], "animals": [{"species": "elk"}]}, {"residentModels": [], "vehicles": [{"kind": "utility"}]}]:
		check.call(not AshfoxRuntime.AshfoxLifeModels.read(invalid, "res://", {}), "reject retired life record")

static func run(runtime: AshfoxRuntime, data: Dictionary, check: Callable, night_world: Callable, stream_scatter: Callable) -> void:
	population(check)
	receivers(night_world.call(runtime, data, "modern_urban", true), check, stream_scatter)
	var doc: Dictionary = data.manifest.duplicate(true)
	doc.worldState.erase("life")
	var empty := runtime.load_world_from_dict(doc)
	check.call(empty != null and empty.life_models.is_empty(), "load world without life")
	if empty != null:
		empty.dispose()
	doc.worldState.weatherPresets = [{"preset": "mist", "precipKind": "none", "fogMultiplier": 3.0}]
	var world := runtime.load_world_from_dict(doc.duplicate(true))
	var base_density: float = world._aerial_fog_density
	world.set_weather("mist")
	check.call(is_equal_approx(world._aerial_fog_density, 3.0 * base_density), "weather scales aerial fog density without mutating WorldEnvironment")
	world.dispose()

static func baked(mat: Material) -> MeshInstance3D:
	var mi := MeshInstance3D.new()
	var mesh := ArrayMesh.new()
	var streams := BoxMesh.new().get_mesh_arrays()
	var exposure := PackedFloat32Array()
	exposure.resize(streams[Mesh.ARRAY_VERTEX].size())
	streams[Mesh.ARRAY_CUSTOM3] = exposure
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, streams, [], {}, Mesh.ARRAY_CUSTOM_R_FLOAT << Mesh.ARRAY_FORMAT_CUSTOM3_SHIFT)
	mesh.surface_set_material(0, mat)
	mi.mesh = mesh
	return mi

static func chunk(world: AshfoxRuntime.AshfoxWorldHandle, x: int, source: StandardMaterial3D) -> Array:
	var node := Node3D.new()
	var first := baked(source)
	node.add_child(first)
	var other := baked(source)
	node.add_child(other)
	var flora := MeshInstance3D.new()
	flora.mesh = BoxMesh.new()
	flora.mesh.material = source
	flora.set_meta("extras", {"ashfoxRole":"flora_ground"})
	node.add_child(flora)
	world.register_chunk(x, 1, node)
	return [first.get_active_material(0), other.get_active_material(0), flora.get_active_material(0)]

static func receivers(world: AshfoxRuntime.AshfoxWorldHandle, check: Callable, stream_scatter: Callable) -> void:
	for frame in range(1, 12):
		world.update_point_lights(Vector3.ZERO, frame)
	check.call(not world._last_sources.is_empty() and world._last_sources[0].w > 0, "active point light before load")
	var baseline := world._receivers.size()
	for i in range(8):
		var source := StandardMaterial3D.new()
		var second := source
		if i % 2 == 0:
			source.resource_name = "material_%d" % i
			second = source.duplicate()
		var left := chunk(world, 0, source)
		var right := chunk(world, 1, second)
		check.call(left == right and left[0] == left[1] and left[0] != left[2], "two chunks share each shader once")
		check.call(world._flora_mats.size() == 2 and world._receivers.size() == baseline + 1, "only live receivers")
		var sm := left[0] as ShaderMaterial
		check.call(sm.get_shader_parameter("point_sources") == world._last_sources, "late baked receiver inherits lights")
		world.unload_chunk(0, 1)
		world.set_wetness({"surfaceWetness":0.65})
		check.call(is_equal_approx(sm.get_shader_parameter("uAshfoxSurfaceWetness"), 0.65), "shared shader remains live")
		world.unload_chunk(1, 1)
		check.call(world._shared_chunk_mats.is_empty() and world._baked_materials.is_empty() and world._material_refs.is_empty(), "final unload evicts variants")
		check.call(world._flora_mats.is_empty() and world._flora_slots.is_empty() and world._receivers.size() == baseline, "final unload drops receivers")
		world.set_wetness({"surfaceWetness":0.1})
		world.update_point_lights(Vector3.ZERO, 12 + i)
		check.call(sm.get_shader_parameter("point_sources") == null and is_equal_approx(sm.get_shader_parameter("uAshfoxSurfaceWetness"),0.65), "no writes after unload")
		var scatter: Array = stream_scatter.call(world)
		check.call(world._receivers.size() == baseline + 2, "regular and instanced scatter registered")
		world.unload_chunk(0, 1)
		for mat in scatter:
			check.call(mat.get_shader_parameter("point_faces") == null, "scatter detached from point faces")
		check.call(world._receivers.size() == baseline and world._flora_mats.is_empty() and world._shared_chunk_mats.is_empty(), "scatter released")
	var a := chunk(world, 0, StandardMaterial3D.new())
	var b := chunk(world, 1, StandardMaterial3D.new())
	check.call(a[0] != b[0] and a[2] != b[2], "unrelated unnamed materials remain distinct")
	world.unload_chunk(0, 1)
	world.set_wetness({"surfaceWetness":0.8})
	check.call(is_equal_approx(b[0].get_shader_parameter("uAshfoxSurfaceWetness"), 0.8), "swapped live slot still updates")
	world.unload_chunk(1, 1)
	check.call(world._material_refs.is_empty() and world._flora_slots.is_empty(), "swapped slots reclaimed")
	world.dispose()
