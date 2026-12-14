extends RefCounted

static func fog(host: WorldEnvironment) -> Array:
	var env := host.environment
	return [env.fog_enabled, env.fog_light_color, env.fog_density]

static func run(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> void:
	var doc: Dictionary = data.manifest.duplicate(true)
	doc.worldState.weatherPresets = [{"preset": "mist", "precipKind": "none", "fogMultiplier": 3.0}]
	var control := runtime.load_world_from_dict(doc)
	var world := runtime.load_world_from_dict(doc.duplicate(true))
	var dry := WorldEnvironment.new()
	var wet := WorldEnvironment.new()
	control.configure_world_atmosphere(null, dry)
	world.configure_world_atmosphere(null, wet)
	for stage in ["golden_hour", "noon", "golden_hour"]:
		var prior := fog(dry)
		world._apply_underwater_fog(0.5)
		for handle in [control, world]:
			handle.set_time_stage(stage)
		check.call(prior != fog(dry) and fog(dry) != fog(wet), "stage refresh keeps underwater override")
		world._apply_underwater_fog(0.0)
		check.call(fog(wet) == fog(dry), "surface returns to latest stage")
	world._apply_underwater_fog(1.0)
	var density := dry.environment.fog_density
	for handle in [control, world]:
		handle.set_weather("mist")
	check.call(is_equal_approx(dry.environment.fog_density, 3 * density), "weather changed baseline")
	check.call(is_equal_approx(wet.environment.fog_density, 0.055), "weather preserves underwater density")
	world.dispose()
	check.call(fog(wet) == fog(dry), "dispose restores latest weather")
	control.dispose()
	dry.free()
	wet.free()
