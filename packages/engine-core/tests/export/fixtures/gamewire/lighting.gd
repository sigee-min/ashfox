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
	doc.worldState.timeStages.append({"stage": "night", "sunElevationDeg": -10.0, "fogDensity": 0.002})
	doc.atmosphere = doc.get("atmosphere", {}).merged({"sunKeyRgb": [1.0, 1.01, 1.04], "skyBounceRgb": [0.16, 0.18, 0.21], "groundBounceRgb": [125, 128, 120], "exposureEv": 0.0, "fogHeightFalloff": 0.0, "clouds": {"altitude": 220.0, "coverage": 0.0, "density": 1.0, "contrast": 1.0}, "grade": {"warmRgb": [255, 240, 220], "coolRgb": [200, 220, 255], "wetRoughnessFloor": 0.2}}, true)
	doc.atmosphere.erase("weather")
	var world := runtime.load_world_from_dict(doc.duplicate(true))
	var base_density: float = world._aerial_fog_density
	world.set_weather("mist")
	check.call(is_equal_approx(world._aerial_fog_density, 3.0 * base_density), "weather scales aerial fog density without mutating WorldEnvironment")
	var sun := DirectionalLight3D.new()
	var env := WorldEnvironment.new()
	var mat := StandardMaterial3D.new()
	mat.roughness = 0.8
	world._look["fogDensity"] = 0.0
	world._look.erase("valleyMist")
	world.manifest["worldState"]["timeStages"][0]["fogDensity"] = 0.0
	world.set_weather("clear")
	var clear_rep: Dictionary = world.configure_world_atmosphere(sun, env, mat)
	var clear_energy := sun.light_energy
	var clear_sky := env.environment.sky.sky_material as PhysicalSkyMaterial
	check.call(bool(clear_rep["ok"]) and not bool(clear_rep["weatherPresent"]) and not env.environment.fog_enabled and env.environment.fog_density == 0.0 and env.environment.fog_height_density == 0.0 and is_equal_approx(env.environment.tonemap_exposure, 1.0) and clear_sky.sun_disk_scale == 1.0 and float(clear_rep["directToSkyRatio"]) >= 4.0 and float(clear_rep["directToSkyRatio"]) <= 5.0, "clear noon preserves zero fog/EV, absent weather, and fixture 4-5:1 ratio")
	world._look["clouds"] = {"altitude": 220.0, "coverage": 1.0, "density": 1.0, "contrast": 1.0}
	world._look["weather"] = {"rain": 1.0, "wetness": 1.0, "puddleLevel": 0.5, "rippleRate": 1.0}
	world._apply_look_weather()
	world.manifest["worldState"]["timeStages"][0]["fogDensity"] = 0.002
	var rain_rep: Dictionary = world.configure_world_atmosphere(sun, env, mat)
	check.call(bool(rain_rep["ok"]) and bool(rain_rep["weatherPresent"]) and clear_sky.turbidity > 20.0 and is_equal_approx(sun.light_energy, clear_energy) and env.environment.fog_enabled and mat.roughness < 0.8 and mat.roughness >= 0.2, "overcast rain maps turbidity and wetness without double-attenuating sun")
	world.set_time_stage("night")
	var night_rep: Dictionary = world.get_look_report()
	check.call(clear_sky.sun_disk_scale == 0.0 and night_rep["directLuminance"] == 0.0, "night stage disables sun disk and horizontal direct luminance")
	world._look["sunKeyRgb"] = [-1.0, 0.0, 0.0]
	var saved_energy := sun.light_energy
	check.call(not bool(world.configure_world_atmosphere(sun, env, mat)["ok"]) and is_equal_approx(sun.light_energy, saved_energy), "malformed sunKeyRgb rejected before mutation")
	world._look["sunKeyRgb"] = [1.0, 1.0, 1.0]
	world._look["skyBounceRgb"] = [0.0, 0.0, 0.0]
	world.set_time_stage("noon")
	var zero_sky: Dictionary = world.configure_world_atmosphere(sun, env, mat)
	check.call(zero_sky["directLuminance"] > 0.0 and zero_sky["skyLuminance"] == 0.0 and zero_sky["directToSkyRatio"] == null and clear_sky.energy_multiplier == 0.0 and env.environment.ambient_light_energy == 0.0, "zero sky reports terms separately and preserves zero energy")
	world._look["sunKeyRgb"] = [0.0, 0.0, 0.0]
	world.configure_world_atmosphere(sun, env, mat)
	check.call(sun.light_energy == 0.0, "zero sunKeyRgb preserves zero DirectionalLight3D energy")
	world.dispose()
	check.call(env.environment == null and is_equal_approx(mat.roughness, 0.8), "dispose restores null environment and material roughness")
	sun.free()
	env.free()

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
