# Native Godot wire-conformance suite invoked from wet.gd.
# Raw GLB inputs are read from res://raw/ (with .gdignore) as unchanged bytes through FileAccess.
# Wire conformance does not prove Godot scene/mesh import of quantized Meshopt GLBs (tracked in #2609).
extends RefCounted

static func _near(a: float, b: float, eps: float = 1e-4) -> bool:
	return absf(a - b) <= eps

static func _vec3(arr: Array) -> Vector3:
	return Vector3(float(arr[0]), float(arr[1]), float(arr[2]))

static func _run_points(check: Callable) -> String:
	var doc: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://points.json"))
	var light_pos := _vec3(doc["light"]["position"])
	var light_radius := float(doc["light"]["radius"])
	var digest := PackedStringArray()
	for item in doc["intersections"]:
		var bmin := _vec3(item["min"])
		var bmax := _vec3(item["max"])
		var actual := AshfoxRuntime.PointSchedule.face_mask(light_pos, light_radius, AABB(bmin, bmax - bmin))
		check.call(actual == int(item["mask"]), "PointSchedule.face_mask mismatch: %d != %d" % [actual, int(item["mask"])])
		digest.append(str(actual))

	var init_data: Dictionary = doc["initialActivation"]
	var sched := AshfoxRuntime.PointSchedule.new()
	var budget := int(init_data["budget"])
	var light_ids: Array = init_data["lights"]
	for lid in light_ids:
		sched.activate(int(lid), light_pos, light_radius, 0)
	var last_frame := 0
	for frame_row in init_data["frames"]:
		var frame := int(frame_row["frame"])
		last_frame = frame
		var jobs := sched.plan(frame, budget)
		var expected_jobs: Array = frame_row["jobs"]
		check.call(jobs.size() == expected_jobs.size(), "PointSchedule frame %d count" % frame)
		for i in range(jobs.size()):
			check.call(int(jobs[i]["light"]) == int(expected_jobs[i][0]) and int(jobs[i]["face"]) == int(expected_jobs[i][1]), "PointSchedule frame %d job %d" % [frame, i])
			sched.complete(jobs[i], frame)
			digest.append("%d:%d" % [int(jobs[i]["light"]), int(jobs[i]["face"])])
		var expected_fade: Array = frame_row["fade"]
		for i in range(light_ids.size()):
			check.call(_near(sched.fade(int(light_ids[i]), frame), float(expected_fade[i]), 1e-5), "PointSchedule fade")
	var next_frame := last_frame + 1
	check.call(sched.plan(next_frame, budget).is_empty(), "drained PointSchedule returns empty")

	# Starvation prevention and non-renderable radius dropping.
	sched.invalidate(AABB(Vector3(1.5, -0.5, -0.5), Vector3.ONE), next_frame)
	sched.activate(9, Vector3(50, 0, 0), 10.0, next_frame)
	var saw_refreshed := false
	for step in range(AshfoxRuntime.FACE_AGE + 2):
		var jobs := sched.plan(next_frame + step, 2)
		for job in jobs:
			if int(job["light"]) == int(light_ids[0]):
				saw_refreshed = true
			sched.complete(job, next_frame + step)
			digest.append("%d/%d" % [int(job["light"]), int(job["face"])])
	check.call(saw_refreshed, "PointSchedule prevents starvation within FACE_AGE")
	sched.activate(9, Vector3(50, 0, 0), 0.05, next_frame + 10)
	check.call(not sched.cubes.has(9), "non-renderable radius erases cube")

	# WorldWire lights_error validation.
	var valid_light := {"fixture": "street_lamp", "position": [0, 2, 0], "color": "#ffffff", "radius": 8, "intensity": 2}
	check.call(AshfoxRuntime.AshfoxWorldWire.lights_error({"nightLights": [valid_light]}, AshfoxRuntime.FIXTURE_WEIGHTS) == "", "valid light accepted")
	var bad_fixture := valid_light.duplicate(true)
	bad_fixture["fixture"] = "nonexistent_fixture"
	check.call(AshfoxRuntime.AshfoxWorldWire.lights_error({"nightLights": [bad_fixture]}, AshfoxRuntime.FIXTURE_WEIGHTS) != "", "unknown fixture rejected")
	var bad_building := valid_light.duplicate(true)
	bad_building["sourceKind"] = "building"
	check.call(AshfoxRuntime.AshfoxWorldWire.lights_error({"interiorLights": [bad_building]}, AshfoxRuntime.FIXTURE_WEIGHTS) != "", "building light without id rejected")
	check.call(AshfoxRuntime.AshfoxWorldWire.lights_error({"subterraneanLights": "invalid"}, AshfoxRuntime.FIXTURE_WEIGHTS) != "", "non-list light section rejected")
	return ",".join(digest)

static func _run_ambient_and_rain(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	var digest := PackedStringArray()
	# ParticleBudget reserve & allocate across all quality tiers.
	for tier_name in ["mobile", "balanced", "high", "ultra"]:
		var tier: Dictionary = AshfoxRuntime.LOOK_QUALITY_TIERS[tier_name]
		for rain in [false, true]:
			for intensity in [0.0, 0.5, 1.0]:
				var plan := AshfoxRuntime.ParticleBudget.reserve(tier, intensity, rain)
				check.call(plan.x >= 0 and plan.y >= 0 and plan.z >= 0 and plan.w >= 0, "ParticleBudget non-negative")
				check.call(plan.x + plan.y + plan.z == int(tier["ambientParticlesMax"]), "ParticleBudget conserves total particles")
				check.call((plan.y > 0) == (rain and intensity > 0.0 and bool(tier["weatherSplashes"])), "ParticleBudget splash gating")
				var budget := {"particles": plan.z, "draws": plan.w}
				var got := AshfoxRuntime.ParticleBudget.allocate(budget, 128, true)
				check.call(got == mini(plan.z, 128) if plan.w > 0 else got == 0, "ParticleBudget allocate")
				digest.append("%d:%d:%d" % [plan.x, plan.y, got])

	# Weather wire validation.
	for bad_kind in ["hail", "", null]:
		var bad_state := {"weatherPresets": [{"preset": "storm", "precipKind": bad_kind}]}
		check.call(AshfoxRuntime.AshfoxWorldWire._weather_error(bad_state) != "", "reject invalid precipKind")

	# Ambient rows texture limit & 128 vs 129 packing + distance culling + shader selection.
	var box_items := []
	for i in range(129):
		box_items.append({"preset": "firefly", "shape": "box", "seed": "b%d" % i, "min": [float(i), 0.0, 0.0], "max": [float(i) + 1.0, 1.0, 1.0], "stageMask": 15, "rateScale": 1.0})
	var packed_rows := []
	check.call(AshfoxRuntime.AshfoxWorldHandle._ambient_rows({"ambientEmitters": box_items}, packed_rows, 1023) != "", "reject oversized emitter count when limit < 1024")
	packed_rows.clear()
	check.call(AshfoxRuntime.AshfoxWorldHandle._ambient_rows({"ambientEmitters": box_items}, packed_rows, 2048) == "" and packed_rows.size() == 129, "pack 129 rows across two texture rows")

	var doc: Dictionary = data["manifest"].duplicate(true)
	doc["worldState"]["life"] = {
		"residentModels": [],
		"ambientPresets": data["presets"],
		"ambientEmitters": [
			{"preset": "hearth_flame", "shape": "point", "seed": "near_flame", "position": [0.0, 1.0, 0.0], "stageMask": 15, "rateScale": 1.0},
			{"preset": "chimney_smoke", "shape": "point", "seed": "near_smoke", "position": [2.0, 1.0, 0.0], "radius": 0.4, "stageMask": 15, "rateScale": 1.0},
			{"preset": "firefly", "shape": "box", "seed": "far_box", "min": [110.0, 0.0, 0.0], "max": [116.0, 2.0, 2.0], "stageMask": 15, "rateScale": 1.0},
		],
	}
	var world := runtime.load_world_from_dict(doc)
	check.call(world != null and world._vfx_texture != null, "ambient emitter texture built")
	world.set_quality("mobile")
	var mobile_groups := world._ambient_demand(Vector3(-5.0, 1.0, 0.0), 15, 4096, 8)
	var mobile_total := 0
	for k in mobile_groups:
		mobile_total += int(mobile_groups[k]["count"])
		world._draw_ambient(k, mobile_groups[k], Vector3(-5.0, 1.0, 0.0))
	check.call(mobile_total > 0 and world._receivers.is_empty(), "mobile tier culls distant box and skips lit receivers")
	for key in world._vfx_nodes:
		var mat: ShaderMaterial = world._vfx_nodes[key].material_override
		check.call(mat.shader.code == AshfoxRuntime.PARTICLE_UNLIT_SOURCE or mat.shader.code == AshfoxRuntime.PARTICLE_UNLIT_SOURCE.replace("blend_mix", "blend_add"), "mobile uses unlit particle shader")
	world.set_quality("ultra")
	var ultra_groups := world._ambient_demand(Vector3(-5.0, 1.0, 0.0), 15, 65536, 8)
	var ultra_total := 0
	for k in ultra_groups:
		ultra_total += int(ultra_groups[k]["count"])
		world._draw_ambient(k, ultra_groups[k], Vector3(-5.0, 1.0, 0.0))
	check.call(ultra_total > mobile_total and not world._receivers.is_empty(), "ultra tier reaches distant box and binds lit particle receivers")
	var smoke_mat: ShaderMaterial = world._vfx_nodes["puff:alpha:lit"].material_override
	check.call(smoke_mat.shader.code == AshfoxRuntime.PARTICLE_SOURCE, "ultra lit smoke binds soft lit shader")
	digest.append("%d:%d" % [mobile_total, ultra_total])

	# Rain column grid: incremental scroll & invalidation must match a cold world byte-for-byte.
	var col_doc: Dictionary = data["manifest"].duplicate(true)
	var hot := runtime.load_world_from_dict(col_doc)
	var cold := runtime.load_world_from_dict(col_doc.duplicate(true))
	hot._sync_columns(Vector3(0.0, 2.0, 0.0))
	hot._sync_columns(Vector3(3.5, 2.0, 6.0))
	hot._invalidate_columns(0, 1)
	hot._sync_columns(Vector3(-2.0, 2.0, 8.0))
	cold._sync_columns(Vector3(-2.0, 2.0, 8.0))
	var hot_bytes := hot._column_pixels.get_data()
	var cold_bytes := cold._column_pixels.get_data()
	check.call(hot_bytes.size() == 64 * 64 * 4 and hot_bytes == cold_bytes, "incremental rain column grid matches cold rebuild byte-for-byte")
	var nonzero_cols := 0
	for i in range(3, hot_bytes.size(), 4):
		if hot_bytes[i] > 0:
			nonzero_cols += 1
	check.call(nonzero_cols > 0, "rain column grid captures shelter roof heights")
	digest.append(str(nonzero_cols))

	hot.dispose()
	cold.dispose()
	world.dispose()
	return ",".join(digest)

static func _dense_enclosures(asymmetric: bool, duplicate: bool) -> Dictionary:
	var enclosures := []
	for i in range(16):
		var adj := []
		for j in range(16):
			if j == i:
				continue
			if asymmetric and i == 15 and j == 0:
				continue
			adj.append(j)
		if duplicate and i == 0:
			adj.append(1)
		enclosures.append({"id": "r%d" % i, "min": [i * 4, 0, 0], "max": [i * 4 + 2, 3, 2], "space": "stone_hall", "openness": 0.25, "adjacent": adj})
	return {"emitters": [], "enclosures": enclosures, "beds": [], "presets": {}}

static func _run_ambience_and_audio(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	var digest := PackedStringArray()
	var vec: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://ambience.json"))
	var tol := float(vec["tolerance"])
	for item in vec["distanceGain"]:
		var got := AshfoxRuntime.AmbienceMath.distance_gain(float(item["distanceM"]), float(item["innerRadiusM"]), float(item["outerRadiusM"]))
		check.call(_near(got, float(item["expected"]), tol), "AmbienceMath.distance_gain")
		digest.append("%.5f" % got)
	for item in vec["polylineProjection"]:
		var pts: Array = item["points"]
		var tree := AshfoxRuntime.AmbienceMath.segments(pts)
		var got := AshfoxRuntime.AmbienceMath.project(item["point"], pts, tree)
		var exp_val: Dictionary = item["expected"]
		check.call(_near(float(got["distance"]), float(exp_val["distance"]), tol) and int(got["segmentIndex"]) == int(exp_val["segmentIndex"]) and _near(float(got["t"]), float(exp_val["t"]), tol), "AmbienceMath.project")
		digest.append("%.5f" % float(got["distance"]))
	for item in vec["outdoorBedOcclusion"]:
		var got := AshfoxRuntime.AmbienceMath.outdoor(item["openness"])
		var exp_val: Dictionary = item["expected"]
		check.call(_near(float(got["gainDb"]), float(exp_val["gainDb"]), tol) and _near(float(got["gain"]), float(exp_val["gain"]), tol) and _near(float(got["lowPassHz"]), float(exp_val["lowPassHz"]), 1e-2), "AmbienceMath.outdoor")
		digest.append("%.5f" % float(got["gain"]))
	for item in vec["crossEnclosureOcclusion"]:
		var rooms := []
		for r in item["enclosures"]:
			rooms.append(AshfoxRuntime.AmbienceMath.acoustic_room(r))
		var got := AshfoxRuntime.AmbienceMath.boundary(int(item["listenerEnclosure"]), int(item["emitterEnclosure"]), rooms)
		var exp_val: Dictionary = item["expected"]
		check.call(_near(float(got["gainDb"]), float(exp_val["gainDb"]), tol) and _near(float(got["gain"]), float(exp_val["gain"]), tol) and _near(float(got["lowPassHz"]), float(exp_val["lowPassHz"]), 1e-2), "AmbienceMath.boundary")
		digest.append("%.2f" % float(got["lowPassHz"]))
	for item in vec["crossfadeAlpha"]:
		var got := AshfoxRuntime.AmbienceMath.alpha(float(item["dtSeconds"]), float(item["crossfadeSeconds"]))
		check.call(_near(got, float(item["expected"]), tol), "AmbienceMath.alpha")
		digest.append("%.5f" % got)
	for item in vec["voicePriority"]:
		var got := AshfoxRuntime.AmbienceMath.priority(item["input"])
		check.call(_near(got, float(item["expected"]), tol), "AmbienceMath.priority")
		digest.append("%.5f" % got)

	# AmbienceWire enclosure graph & 3-axis overlap validation.
	check.call(AshfoxRuntime.AshfoxAmbienceWire.section_error(_dense_enclosures(false, false)) == "", "dense symmetric enclosure graph accepted")
	check.call(AshfoxRuntime.AshfoxAmbienceWire.section_error(_dense_enclosures(true, false)) != "", "asymmetric enclosure graph rejected")
	check.call(AshfoxRuntime.AshfoxAmbienceWire.section_error(_dense_enclosures(false, true)) != "", "duplicate adjacent index rejected")
	var amb_fix: Dictionary = data["ambienceFixture"]
	var base_amb: Dictionary = amb_fix["base"]
	var sample_bed: Dictionary = amb_fix["bed"]
	var sample_enc: Dictionary = amb_fix["enclosure"]
	check.call(AshfoxRuntime.AshfoxAmbienceWire.section_error(base_amb) == "", "base ambienceFixture accepted")
	for pair in [[[10, 0, 10], [12, 2, 12], true], [[0, 0, 10], [9, 2, 12], false], [[10, 3, 10], [12, 5, 12], false], [[10, 0, 0], [12, 2, 9], false]]:
		var probe: Dictionary = base_amb.duplicate(true)
		var b: Dictionary = sample_bed.duplicate(true)
		b["min"] = pair[0]
		b["max"] = pair[1]
		probe["beds"] = [b]
		probe["enclosures"] = [sample_enc.duplicate(true)]
		var err := AshfoxRuntime.AshfoxAmbienceWire.section_error(probe)
		check.call((not err.is_empty()) == bool(pair[2]), "3-axis bed/enclosure overlap check")

	# AmbienceMix spatial ranking on view.json ambience.
	var view_data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://view.json"))
	var section: Dictionary = view_data["ambience"]
	check.call(AshfoxRuntime.AshfoxAmbienceWire.section_error(section) == "", "view.json ambience valid")
	var mix := AshfoxRuntime.AmbienceMix.new(section, [])
	var indoor := mix.room_at(Vector3.ZERO)
	var outdoor := mix.room_at(Vector3(5, 0, 0))
	check.call(indoor == 0 and outdoor == -1, "AmbienceMix room_at indoor/outdoor")
	var allow_all := func(_k, _s): return true
	var in_choices := mix.rank(Vector3.ZERO, indoor, "noon", 0.0, "clear", 8, allow_all)
	var out_choices := mix.rank(Vector3(5, 0, 0), outdoor, "noon", 0.0, "clear", 8, allow_all)
	check.call(in_choices.size() == 2 and out_choices.size() == 2, "AmbienceMix ranks both emitters")
	check.call(float(in_choices[0]["priority"]) > float(in_choices[1]["priority"]), "AmbienceMix priority descending")
	digest.append("%.4f:%.4f" % [float(in_choices[0]["priority"]), float(out_choices[0]["priority"])])

	# Native Godot AudioStreamWAV / AudioStreamPlayer3D configuration.
	runtime._assets_by_id["native_loop_wav"] = {"variants": [{"sampleRate": 48000, "playback": {"kind": "loop", "startFrame": 1200, "endFrame": 48000}}]}
	var wav := AudioStreamWAV.new()
	wav.format = AudioStreamWAV.FORMAT_16_BITS
	wav.mix_rate = 48000
	wav.data = PackedByteArray([0, 0, 0, 0])
	runtime.register_audio_stream("native_loop_wav", wav)
	var p_loop := AudioStreamPlayer3D.new()
	var p_shot := AudioStreamPlayer3D.new()
	runtime.add_child(p_loop)
	runtime.add_child(p_shot)
	check.call(runtime.configure_audio_player("native_loop_wav", p_loop, false), "configure looping WAV")
	check.call(p_loop.stream == wav and wav.loop_mode == AudioStreamWAV.LOOP_FORWARD and wav.loop_begin == 1200 and wav.loop_end == 48000, "WAV loop points applied")
	check.call(runtime.configure_audio_player("native_loop_wav", p_shot, true), "configure one-shot WAV")
	check.call(p_shot.stream != wav and (p_shot.stream as AudioStreamWAV).loop_mode == AudioStreamWAV.LOOP_DISABLED and wav.loop_mode == AudioStreamWAV.LOOP_FORWARD, "one-shot duplicates WAV without mutating shared loop")
	p_loop.stop()
	p_shot.stop()
	runtime.remove_child(p_loop)
	runtime.remove_child(p_shot)
	p_loop.free()
	p_shot.free()
	return ",".join(digest)

static func _run_camera_and_world(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	var digest := PackedStringArray()
	var cases: Dictionary = data["cameraCases"]
	for valid in cases["valid"]:
		check.call(AshfoxRuntime.AshfoxWorldWire.camera_error(valid) == "", "camera_error accepts valid record")
	for bad in cases["invalid"]:
		check.call(AshfoxRuntime.AshfoxWorldWire.camera_error(bad["record"]) != "", "camera_error rejects invalid %s" % str(bad["field"]))

	# Real WorldEnvironment, Compositor, Camera3D, DirectionalLight3D & _worlds load/unload/reload lifecycle.
	var view_data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://view.json"))
	var doc: Dictionary = data["manifest"].duplicate(true)
	var before_worlds := runtime._worlds.size()
	var world := runtime.load_world_from_dict(doc)
	check.call(runtime._worlds.size() == before_worlds + 1, "world registered in runtime._worlds")
	var host := WorldEnvironment.new()
	var orig_env := Environment.new()
	orig_env.tonemap_exposure = 1.35
	var orig_sky := Sky.new()
	var orig_sky_mat := PhysicalSkyMaterial.new()
	orig_sky.sky_material = orig_sky_mat
	orig_env.sky = orig_sky
	host.environment = orig_env
	var orig_comp := Compositor.new()
	host.compositor = orig_comp
	var cam := Camera3D.new()
	cam.fov = 75.0
	var orig_attr := CameraAttributesPractical.new()
	cam.attributes = orig_attr
	var sun := DirectionalLight3D.new()
	var orig_sun_energy := sun.light_energy
	var orig_sun_color := sun.light_color
	var std_mat := StandardMaterial3D.new()
	std_mat.roughness = 0.8
	var unshaded_mat := StandardMaterial3D.new()
	unshaded_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	unshaded_mat.roughness = 0.8
	runtime.add_child(cam)
	runtime.add_child(sun)
	world.configure_world_atmosphere(sun)
	var cam_bytes := FileAccess.get_file_as_bytes("res://raw/camera.glb")
	check.call(world.apply_glb_look(cam_bytes), "apply_glb_look accepts compiled camera.glb")
	world._update_view(0.016, Vector3.ZERO, cam)
	check.call(sun.light_energy > 0.0, "configure_world_atmosphere drives declared sun light")
	check.call(_near(cam.fov, 75.0, 1e-4) and cam.attributes == orig_attr, "world load preserves host camera FOV and attributes")
	check.call(host.environment == orig_env and _near(host.environment.tonemap_exposure, 1.35, 1e-4), "world load preserves host environment")
	check.call(host.compositor == orig_comp and host.compositor.compositor_effects.is_empty(), "world load installs no custom compositor")
	var bad_target: Dictionary = world.configure_world_atmosphere(sun, cam)
	check.call(not bool(bad_target["ok"]) and host.environment == orig_env, "unsupported world_env target fails closed before mutation")
	var rep: Dictionary = world.configure_world_atmosphere(sun, host, [std_mat, unshaded_mat])
	var scoped_env: Environment = host.environment
	check.call(bool(rep["ok"]) and scoped_env != orig_env and scoped_env.sky is Sky and scoped_env.sky.sky_material is PhysicalSkyMaterial, "WorldEnvironment binds scoped Sky and PhysicalSkyMaterial")
	check.call(rep["unsupported"].has("clouds.volumetricShape") and rep["unsupported"].has("material_targets[1]:unshaded") and _near(unshaded_mat.roughness, 0.8, 1e-4), "reports unsupported controls and skips unshaded target")
	check.call(_near(scoped_env.tonemap_exposure, pow(2.0, float(world._look["exposureEv"])), 1e-4) and _near(orig_env.tonemap_exposure, 1.35, 1e-4) and orig_env.sky == orig_sky and orig_sky.sky_material == orig_sky_mat, "exposureEv applied once without mutating host resources")
	check.call(world.configure_world_atmosphere(sun, host, [std_mat, unshaded_mat])["ok"] and host.environment == scoped_env and host.compositor == orig_comp, "repeated bind is idempotent and installs no compositor")
	var other_w := runtime.load_world_from_dict(doc)
	check.call(bool(other_w.configure_world_atmosphere(sun, host, [std_mat])["ok"]) and host.environment != scoped_env and host.environment != orig_env, "second simultaneous world isolates its own environment")
	other_w.dispose()
	check.call(host.environment == scoped_env and orig_env.sky == orig_sky and orig_sky.sky_material == orig_sky_mat, "unloading second world preserves first world and original resources")
	world.dispose()
	world.dispose()
	check.call(host.environment == orig_env and _near(orig_env.tonemap_exposure, 1.35, 1e-4) and orig_env.sky == orig_sky and orig_sky.sky_material == orig_sky_mat, "dispose restores original WorldEnvironment/Sky/PhysicalSkyMaterial")
	check.call(_near(sun.light_energy, orig_sun_energy, 1e-4) and sun.light_color == orig_sun_color and _near(std_mat.roughness, 0.8, 1e-4), "dispose restores original DirectionalLight3D and material roughness")
	check.call(runtime._worlds.size() == before_worlds, "double dispose cleans _worlds once")
	var reloaded := runtime.load_world_from_dict(doc)
	check.call(reloaded != null and runtime._worlds.size() == before_worlds + 1, "reload succeeds after dispose")
	reloaded.configure_world_atmosphere(sun)
	check.call(host.compositor == orig_comp and host.compositor.compositor_effects.is_empty(), "reload installs no custom compositor")
	reloaded.dispose()
	check.call(runtime._worlds.size() == before_worlds, "reload dispose cleans _worlds")
	orig_sky.sky_material = null
	runtime.remove_child(sun)
	sun.free()
	runtime.remove_child(cam)
	cam.free()
	host.free()
	digest.append("%.2f:%d" % [float(view_data["fov"]), cases["valid"].size()])
	return ",".join(digest)

static func _snapshot_terrain_variants(w: AshfoxRuntime.AshfoxWorldHandle, mi: MeshInstance3D, check: Callable) -> Array:
	var ov: Material = mi.get_surface_override_material(0)
	check.call(w._terrain_material != null and w._terrain_mid_material != null and w._terrain_far_material != null and w._terrain_surfaces.size() == 1 and w._terrain_arr_mats.size() == 3 and ov != null, "terrain variants baseline")
	var out: Array = []
	if w._terrain_material != ov: out.append(weakref(w._terrain_material))
	if w._terrain_mid_material != ov: out.append(weakref(w._terrain_mid_material))
	if w._terrain_far_material != ov: out.append(weakref(w._terrain_far_material))
	return out

static func _run_bake_water_ssr_and_depth(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	var digest := PackedStringArray()
	# Real compiled meshopt v0 decode + malformed rejections.
	var meshopt: Dictionary = data["meshopt"]
	var count := int(meshopt["count"])
	var stride := int(meshopt["stride"])
	var raw := Marshalls.base64_to_raw(str(meshopt["rawBase64"]))
	var encoded := Marshalls.base64_to_raw(str(meshopt["encodedBase64"]))
	var decoded := AshfoxRuntime.AshfoxWorldBatch.decode_meshopt_attributes_v0(encoded, count, stride)
	check.call(decoded == raw, "Godot decode_meshopt_attributes_v0 matches compiled bytes")
	var bad_ver := encoded.duplicate()
	bad_ver[0] = 0xA1
	check.call(AshfoxRuntime.AshfoxWorldBatch.decode_meshopt_attributes_v0(bad_ver, count, stride).is_empty(), "Godot rejects v1 meshopt header")
	check.call(AshfoxRuntime.AshfoxWorldBatch.decode_meshopt_attributes_v0(PackedByteArray([0xA0, 1, 2]), count, stride).is_empty(), "Godot rejects truncated meshopt")
	check.call(AshfoxRuntime.AshfoxWorldBatch.decode_meshopt_attributes_v0(encoded, 0, stride).is_empty(), "Godot rejects zero count")
	check.call(AshfoxRuntime.AshfoxWorldBatch.decode_meshopt_attributes_v0(encoded, count, 3).is_empty(), "Godot rejects unaligned stride")

	# Attribute layout, compressed view, mesh streams, and child slot matching.
	var good_layout := AshfoxRuntime.AshfoxWorldBatch._attribute_layout({"count": count, "type": "VEC4", "componentType": 5121, "normalized": true}, {"byteLength": count * 4, "byteStride": 4}, 4, count)
	check.call(not good_layout.is_empty(), "_attribute_layout accepts valid VEC4 u8 normalized")
	check.call(AshfoxRuntime.AshfoxWorldBatch._attribute_layout({"count": count, "type": "VEC4", "componentType": 5126, "normalized": true}, {"byteLength": count * 16}, 4, count).is_empty(), "_attribute_layout rejects normalized float")
	var views := {}
	var mo := {"mode": "ATTRIBUTES", "filter": "NONE", "buffer": 0, "byteOffset": 0, "byteLength": encoded.size(), "byteStride": stride, "count": count}
	var view_bytes := AshfoxRuntime.AshfoxWorldBatch._compressed_view(mo, good_layout, encoded, views, 0)
	check.call(view_bytes == raw and views.has(0), "_compressed_view decodes and caches")
	var bad_mo := mo.duplicate(true)
	bad_mo["filter"] = "OCTAHEDRAL"
	check.call(AshfoxRuntime.AshfoxWorldBatch._compressed_view(bad_mo, good_layout, encoded, {}, 0).is_empty(), "_compressed_view rejects unsupported filter")
	var streams := AshfoxRuntime.AshfoxWorldBatch._mesh_streams([{"attributes": {"_SKY_EDGE": 0}}, {"attributes": {"_LIGHT_ST": 1}}], 2)
	check.call(streams.has("_SKY_EDGE") and streams.has("_LIGHT_ST"), "_mesh_streams detects attributes")

	var parent := Node3D.new()
	var c0 := Node3D.new()
	c0.name = "first"
	var c1 := Node3D.new()
	c1.name = "second"
	parent.add_child(c0)
	parent.add_child(c1)
	var slots := AshfoxRuntime.AshfoxWorldBatch._child_slots(parent)
	var used := {}
	check.call(AshfoxRuntime.AshfoxWorldBatch._take_slot(slots, used, "second", 0, 2) == 1, "_take_slot resolves named child")
	check.call(AshfoxRuntime.AshfoxWorldBatch._take_slot(slots, used, "missing", 0, 2) == 0, "_take_slot falls back to index")
	check.call(AshfoxRuntime.AshfoxWorldBatch._take_slot(slots, used, "first", 0, 2) == -1, "_take_slot returns -1 when exhausted")
	var dup_used := {}
	var dup_slots := {"dup": [1, 0]}
	check.call(AshfoxRuntime.AshfoxWorldBatch._take_slot(dup_slots, dup_used, "dup", 0, 2) == 0 and AshfoxRuntime.AshfoxWorldBatch._take_slot(dup_slots, dup_used, "dup", 1, 2) == 1, "_take_slot preserves duplicate order")
	parent.free()

	# BAT schema version acceptance check (v1/v99 push_error rejections run in bat_reject.gd).
	check.call(AshfoxRuntime.AshfoxLifeModels._valid_bat_version("a.bat.json", 2), "BAT v2 accepted")

	# Water ripple material caching.
	var doc: Dictionary = data["manifest"].duplicate(true)
	var world := runtime.load_world_from_dict(doc)
	var water_shader_mat := ShaderMaterial.new()
	water_shader_mat.shader = load("res://ashfox_world_water.gdshader") as Shader
	world.set_water_material(water_shader_mat)
	var img_a := Image.create(2, 2, false, Image.FORMAT_RGBA8)
	var tex_a := ImageTexture.create_from_image(img_a)
	var tex_b := ImageTexture.create_from_image(img_a)
	var std_a := StandardMaterial3D.new()
	std_a.normal_texture = tex_a
	var std_b := StandardMaterial3D.new()
	std_b.normal_texture = tex_b
	var m0 := world._body_material(0, std_a) as ShaderMaterial
	var m1 := world._body_material(0, std_a) as ShaderMaterial
	var m2 := world._body_material(0, std_b) as ShaderMaterial
	check.call(m0 != null and m0 == m1 and m0 != m2, "water _body_material caches by (body, ripple_map)")
	check.call(m0.get_shader_parameter("ripple_map") == tex_a and m2.get_shader_parameter("ripple_map") == tex_b, "water ripple_map bound")

	# #3088: retained disposed world immediately releases terrain variants and surface cache.
	var live := runtime.load_world_from_dict(doc)
	var tcam := Camera3D.new()
	runtime.add_child(tcam)
	var meshes: Array = []
	for w in [world, live]:
		var mi := MeshInstance3D.new()
		mi.mesh = BoxMesh.new()
		w.root.add_child(mi)
		w.terrain_relief_depths_m = PackedFloat32Array([0.03])
		w._ensure_terrain_variants()
		w._track_terrain_surface(mi, 0, {})
		w._update_terrain_variants(tcam.global_position, tcam)
		meshes.append(mi)
	var refs: Array = _snapshot_terrain_variants(world, meshes[0], check)
	world.dispose()
	world.dispose()
	live._update_terrain_variants(tcam.global_position, tcam)
	check.call(world._terrain_material == null and world._terrain_mid_material == null and world._terrain_far_material == null, "double dispose nulls terrain variants")
	check.call(world._terrain_surfaces.is_empty() and world._terrain_arr_mats.is_empty() and world._receivers.is_empty(), "double dispose clears terrain caches and receivers")
	check.call(world._terrain_last_pom_steps == -1 and world._terrain_last_pom_shadow_steps == -1 and world._terrain_last_proj_scale_px == -1.0, "double dispose resets terrain pom state")
	check.call(refs.size() == 2 and refs.all(func(r): return r.get_ref() == null), "double dispose frees unattached terrain variants")
	check.call(is_instance_valid(tcam) and tcam.is_inside_tree(), "double dispose keeps borrowed camera")
	check.call(live._terrain_material != null and live._terrain_mid_material != null and live._terrain_far_material != null and live._terrain_surfaces.size() == 1, "double dispose keeps live world terrain variants")
	live.dispose()
	runtime.remove_child(tcam)
	tcam.free()

	# Compile shipped POINT_DEPTH shader in opaque & ACTOR_SCISSOR variants in Godot.
	var opaque_depth := Shader.new()
	opaque_depth.code = AshfoxRuntime.POINT_DEPTH
	check.call(not opaque_depth.get_shader_uniform_list().any(func(u): return u["name"] == "actor_alpha_cutoff"), "opaque POINT_DEPTH compiles without scissor uniforms")
	var scissor_bm := StandardMaterial3D.new()
	scissor_bm.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
	scissor_bm.alpha_scissor_threshold = 0.42
	var scissor_depth := AshfoxRuntime.AshfoxWorldHandle._build_scissor_depth(scissor_bm)
	check.call(scissor_depth.shader.get_shader_uniform_list().any(func(u): return u["name"] == "actor_alpha_cutoff"), "ACTOR_SCISSOR POINT_DEPTH compiles with scissor uniforms")
	check.call(_near(float(scissor_depth.get_shader_parameter("actor_alpha_cutoff")), 0.42, 1e-4), "ACTOR_SCISSOR binds alpha cutoff")

	digest.append("%d" % [decoded.size()])
	return ",".join(digest)

static func _run_voxel_gi(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	var no_gi_doc: Dictionary = data["manifest"].duplicate(true)
	for cm in no_gi_doc.get("chunks", []):
		cm.erase("giBinPath"); cm.erase("giBrickCount"); cm.erase("voxelGi")
	var no_gi := runtime.load_world_from_dict(no_gi_doc, "", "high")
	check.call(no_gi.register_chunk(0, 0, Node3D.new()) and no_gi.gi_active_brick_count() == 0, "no-GI valid")
	no_gi.dispose()
	var doc: Dictionary = data["manifest"].duplicate(true)
	doc["chunks"][0]["giBinPath"] = "chunks/c_0_0.gi.bin"; doc["chunks"][0]["giBrickCount"] = 8
	var payload := PackedByteArray(); payload.resize(28 + 8 * 72048)
	payload[0] = 65; payload[1] = 71; payload[2] = 73; payload[3] = 66
	payload.encode_u16(4, 1); payload.encode_u16(6, 8); payload.encode_u16(8, 1); payload.encode_u16(10, 10); payload.encode_u16(12, 1)
	payload.encode_u32(24, 8)
	for k in range(8):
		var o := 28 + k * 72048
		payload.encode_s32(o + 4, k); payload.encode_float(o + 12, 1.0)
		payload.encode_float(o + 28, 8.0); payload.encode_float(o + 32, 8.0); payload.encode_float(o + 36, 8.0)
		payload[o + 40] = 1; payload[o + 41] = 1; payload.encode_u32(o + 44, 1000)
		for c in range(1000):
			payload.encode_float(o + 48 + 2000 * 4 + c * 4, 0.75)
			payload.encode_float(o + 48 + 6000 * 4 + c * 16, 0.5)
	var w := runtime.load_world_from_dict(doc, "res://missing_gi", "high")
	check.call(w.register_chunk(0, 0, Node3D.new(), PackedByteArray(), PackedByteArray(), PackedByteArray(), PackedByteArray(), payload) and w.gi_active_brick_count() == 8, "GI 8 bricks")
	var sample := w.voxel_gi().eval_indirect(Vector3i(0, 3, 0), 1, 1, 1, Vector3.UP)
	check.call(bool(sample["valid"]) and sample["r"] > 0.3 and _near(float(sample["sky_visibility"]), 0.75, 1e-4), "GI vectors")
	var bad_magic := payload.duplicate(); bad_magic[0] = 0
	var bad_nan := payload.duplicate(); bad_nan.encode_float(28 + 48, NAN)
	var stale := w.begin_chunk_gi_generation(0, 0)
	check.call(w.unload_chunk(0, 0) and w.gi_active_brick_count() == 0 and not w.apply_chunk_gi(0, 0, payload, stale), "GI evict/stale")
	check.call(not bool(w._validate_and_decode_chunk_gi(0, 0, doc["chunks"][0], bad_magic)["ok"]) and not bool(w._validate_and_decode_chunk_gi(0, 0, doc["chunks"][0], bad_nan)["ok"]), "GI bad magic/NaN")
	check.call(not bool(w._validate_and_decode_chunk_gi(0, 0, doc["chunks"][0], PackedByteArray())["ok"]) and not bool(w._validate_and_decode_chunk_gi(0, 0, {"cx": 0, "cz": 0, "giBinPath": "../x.gi.bin"}, payload)["ok"]), "GI missing/path")
	var empty_base := runtime.load_world_from_dict(doc, "", "high")
	check.call(not bool(empty_base._validate_and_decode_chunk_gi(0, 0, doc["chunks"][0], PackedByteArray())["ok"]), "GI missing empty baseDir")
	empty_base.dispose()
	check.call(w.register_chunk(0, 0, Node3D.new(), PackedByteArray(), PackedByteArray(), PackedByteArray(), PackedByteArray(), payload) and w.gi_active_brick_count() == 8, "GI reload 8")
	w.set_quality("mobile"); check.call(w.voxel_gi() == null and w.gi_active_brick_count() == 0 and w._gi_ready == 0.0, "GI mobile off")
	w.set_quality("balanced"); check.call(w.voxel_gi() != null and w.voxel_gi().get_tier() == "balanced" and w.gi_active_brick_count() == 8, "GI mobile replay")
	var ext := AshfoxVoxelGi.new("ultra"); w.register_voxel_gi(ext)
	check.call(w.voxel_gi() == ext and w.gi_active_brick_count() == 8, "GI late attach")
	w.dispose(); w.dispose()
	check.call(w.voxel_gi() == null and w.gi_active_brick_count() == 0 and ext.active_brick_count() == 8, "GI dispose keeps borrowed")
	# #3126: zero-publication producer attach/replace immediately updates and clears shader bindings.
	var gi_sh := Shader.new()
	gi_sh.code = "shader_type spatial; uniform sampler2D uAshfoxGiPacked : hint_default_black, filter_nearest, repeat_disable; uniform vec2 uAshfoxGiAtlasSize = vec2(800.0, 80.0); uniform float uAshfoxGiReady = 0.0; uniform vec4 uAshfoxGiGrid = vec4(8.0, 1.0, 1.0, 8.0); uniform vec4 uAshfoxGiOrigin = vec4(0.0, 0.0, 0.0, 0.0); uniform mat4 uAshfoxGiInvWorld; uniform vec4 uAshfoxGiBrickKeys[64]; void fragment() { ALBEDO = vec3(uAshfoxGiReady); }"
	var gi_sm := ShaderMaterial.new(); gi_sm.shader = gi_sh
	var gi_w := runtime.load_world_from_dict(no_gi_doc, "", "high"); gi_w._terrain_material = gi_sm
	gi_w.register_voxel_gi(ext)
	var orig_on = gi_sm.get_shader_parameter("uAshfoxGiOrigin")
	var k_on = gi_sm.get_shader_parameter("uAshfoxGiBrickKeys")
	check.call(gi_w._gi_ready == 1.0 and gi_sm.get_shader_parameter("uAshfoxGiReady") == 1.0 and gi_sm.get_shader_parameter("uAshfoxGiPacked") == ext.get_packed_texture() and orig_on != null and orig_on.w == 8.0 and k_on != null and k_on.size() == AshfoxVoxelGi.MAX_BRICKS and k_on[0].w >= 0.0 and k_on[8].w == -1.0, "GI empty replay attach")
	var empty_gi := AshfoxVoxelGi.new("high"); gi_w.register_voxel_gi(empty_gi)
	var orig_off = gi_sm.get_shader_parameter("uAshfoxGiOrigin")
	var k_off = gi_sm.get_shader_parameter("uAshfoxGiBrickKeys")
	check.call(gi_w.voxel_gi() == empty_gi and gi_w._gi_ready == 0.0 and gi_sm.get_shader_parameter("uAshfoxGiReady") == 0.0 and gi_sm.get_shader_parameter("uAshfoxGiPacked") == null and orig_off != null and orig_off.w == 0.0 and k_off != null and k_off[0].w == -1.0 and ext.active_brick_count() == 8, "GI empty replay replace")
	gi_w.dispose(); empty_gi.dispose()
	ext.dispose()
	# #3125: three-axis border exchange (halos get opposite core, cores blend) and eviction (Y=-1..0 included).
	var ch_names := ["sh_r", "sh_g", "sh_b"]
	var exp_a := [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0]
	var exp_b := [5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0, 14.0, 15.0, 16.0]
	var exp_m := [3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0, 14.0]
	var exp_k := [21.0, 22.0, 23.0, 24.0, 25.0, 26.0, 27.0, 28.0, 29.0, 30.0, 31.0, 32.0]
	var exp_z := [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
	var far_i := AshfoxVoxelGi.cell_index(4, 4, 4)
	for row in [[Vector3i(0, 0, 0), Vector3i(1, 0, 0), 0], [Vector3i(0, -1, 0), Vector3i(0, 0, 0), 1], [Vector3i(0, 0, 0), Vector3i(0, 0, 1), 2]]:
		var lo: Vector3i = row[0]; var hi: Vector3i = row[1]; var ax: int = row[2]
		for end in [0, 1]:
			for is_baked in ([false, true] if ax == 1 else [false]):
				var gi := AshfoxVoxelGi.new("high")
				var mk := func(co: Vector3i) -> Dictionary:
					var z0 := PackedFloat32Array(); z0.resize(1000)
					var z1 := PackedFloat32Array(); z1.resize(1000); z1.fill(1.0)
					var z3 := PackedFloat32Array(); z3.resize(3000)
					var r := PackedFloat32Array(); r.resize(4000); var g := PackedFloat32Array(); g.resize(4000); var b_ := PackedFloat32Array(); b_.resize(4000)
					return {"cx": co.x, "cy": co.y, "cz": co.z, "cell_scale_m": 1.0, "bounds_min": Vector3.ZERO, "bounds_max": Vector3(8, 8, 8), "valid": true, "static_bounce_excluded": true, "baked_sh": is_baked, "opacity": z0, "transmittance": z0.duplicate(), "sky_visibility": z1, "albedo": z3, "emissive": z3.duplicate(), "sh_r": r, "sh_g": g, "sh_b": b_}
				var ba: Dictionary = mk.call(lo); var bb: Dictionary = mk.call(hi)
				gi.register_brick(lo, ba); gi.register_brick(hi, bb); gi.step_dirty(Vector3.UP, Color.BLACK, 0.0)
				check.call(gi._dirty_queue.is_empty(), "GI border queue drained")
				var i8 := AshfoxVoxelGi._border_cell_index(ax, 8, 2, 3); var i9 := AshfoxVoxelGi._border_cell_index(ax, 9, 2, 3)
				var i1 := AshfoxVoxelGi._border_cell_index(ax, 1, 2, 3); var i0 := AshfoxVoxelGi._border_cell_index(ax, 0, 2, 3)
				for ch in range(3):
					var ar: PackedFloat32Array = ba[ch_names[ch]]; var br: PackedFloat32Array = bb[ch_names[ch]]
					for c in range(4):
						var k := ch * 4 + c
						ar[i8 * 4 + c] = exp_a[k]; br[i1 * 4 + c] = exp_b[k]
						ar[far_i * 4 + c] = exp_k[k]; br[far_i * 4 + c] = exp_k[k]
				gi._exchange_borders()
				var rd := func(bk: Dictionary, idx: int) -> Array:
					var out := []
					for ch in range(3):
						var arr: PackedFloat32Array = bk[ch_names[ch]]
						for c in range(4): out.append(arr[idx * 4 + c])
					return out
				check.call(rd.call(ba, i9) == exp_b and rd.call(bb, i0) == exp_a and rd.call(ba, i8) == exp_m and rd.call(bb, i1) == exp_m, "GI border exchange ax=%d" % ax)
				var drop: Vector3i = hi if end == 1 else lo; var sk: Vector3i = lo if end == 1 else hi
				var sv: Dictionary = ba if end == 1 else bb; var hc := 9 if end == 1 else 0; var sc := 8 if end == 1 else 1
				var slot := gi.get_brick_slot(sk)
				gi._upload_brick_to_images(slot, sv); gi.flush_atlas_textures()
				check.call(gi.evict_brick(drop), "GI border evict")
				check.call(rd.call(sv, AshfoxVoxelGi._border_cell_index(ax, hc, 2, 3)) == exp_z and rd.call(sv, AshfoxVoxelGi._border_cell_index(ax, sc, 2, 3)) == exp_m and rd.call(sv, far_i) == exp_k, "GI evict halo/core/far ax=%d end=%d" % [ax, end])
				var hp := Vector3i(hc, 2, 3) if ax == 0 else (Vector3i(2, hc, 3) if ax == 1 else Vector3i(2, 3, hc))
				var sp := Vector3i(sc, 2, 3) if ax == 0 else (Vector3i(2, sc, 3) if ax == 1 else Vector3i(2, 3, sc))
				var hpx := gi._packed_image.get_pixel((slot % 8) * 100 + hp.y * 10 + hp.x, (slot / 8) * 10 + hp.z)
				var spx := gi._packed_image.get_pixel((slot % 8) * 100 + sp.y * 10 + sp.x, (slot / 8) * 10 + sp.z)
				check.call(hpx.r == 0.0 and hpx.g == 0.0 and hpx.b == 0.0 and _near(spx.r, exp_m[0] * AshfoxVoxelGi.LPV_COS_C0, 0.02), "GI evict packed refresh ax=%d end=%d" % [ax, end])
				check.call(gi._dirty_queue.is_empty() if is_baked else (gi._dirty_queue.size() == 1 and gi._dirty_queue[0] == sk), "GI evict requeue ax=%d baked=%s" % [ax, str(is_baked)])
				gi.dispose()
	# #3156: refill freed voxel GI slots from still-resident chunks in deterministic order.
	var mk_gi := func(cx: int, ys: Array, r_val: float) -> PackedByteArray:
		var buf := PackedByteArray(); buf.resize(28 + ys.size() * 72048)
		buf[0] = 65; buf[1] = 71; buf[2] = 73; buf[3] = 66
		buf.encode_u16(4, 1); buf.encode_u16(6, 8); buf.encode_u16(8, 1); buf.encode_u16(10, 10); buf.encode_u16(12, 1)
		buf.encode_s32(16, cx); buf.encode_u32(24, ys.size())
		for i in range(ys.size()):
			var o := 28 + i * 72048
			buf.encode_s32(o, cx); buf.encode_s32(o + 4, int(ys[i])); buf.encode_float(o + 12, 1.0)
			buf.encode_float(o + 28, 8.0); buf.encode_float(o + 32, 8.0); buf.encode_float(o + 36, 8.0)
			buf[o + 40] = 1; buf[o + 41] = 1; buf.encode_u32(o + 44, 1000)
			buf.encode_float(o + 48 + 2000 * 4 + AshfoxVoxelGi.cell_index(1, 1, 1) * 4, 1.0)
			buf.encode_float(o + 48 + 6000 * 4 + AshfoxVoxelGi.cell_index(1, 1, 1) * 16, r_val)
		return buf
	var rf := runtime.load_world_from_dict(no_gi_doc, "", "high")
	var rf_sm := ShaderMaterial.new(); rf_sm.shader = gi_sh; rf._terrain_material = rf_sm
	for cx in range(64): rf.register_chunk(cx, 0, Node3D.new(), PackedByteArray(), PackedByteArray(), PackedByteArray(), PackedByteArray(), mk_gi.call(cx, [0], 0.25))
	rf.register_chunk(65, 0, Node3D.new(), PackedByteArray(), PackedByteArray(), PackedByteArray(), PackedByteArray(), mk_gi.call(65, [0], 0.6))
	rf.register_chunk(64, 0, Node3D.new(), PackedByteArray(), PackedByteArray(), PackedByteArray(), PackedByteArray(), mk_gi.call(64, [0], 0.75))
	check.call(rf.gi_active_brick_count() == 64 and not rf.voxel_gi().has_brick(Vector3i(64, 0, 0)) and not rf.voxel_gi().has_brick(Vector3i(65, 0, 0)), "GI refill baseline 64+blocked")
	check.call(rf.apply_chunk_gi(64, 0, mk_gi.call(64, [0], 0.9)) and rf.unload_chunk(0, 0) and rf.gi_active_brick_count() == 64, "GI refill recovers replaced blocked chunk")
	var r64 := rf.voxel_gi().get_brick_slot(Vector3i(64, 0, 0))
	var rkeys = rf_sm.get_shader_parameter("uAshfoxGiBrickKeys")
	var has_k64 := false
	for k in rkeys:
		if k == Vector4(64.0, 0.0, 0.0, float(r64)):
			has_k64 = true
	var rpx := rf.voxel_gi()._packed_image.get_pixel((r64 % 8) * 100 + 11, (r64 / 8) * 10 + 1)
	check.call(r64 >= 0 and not rf.voxel_gi().has_brick(Vector3i(0, 0, 0)) and not rf.voxel_gi().has_brick(Vector3i(65, 0, 0)) and has_k64 and _near(rpx.r, 0.9 * AshfoxVoxelGi.LPV_COS_C0, 0.02), "GI refill key/packed/order")
	check.call(rf.unload_chunk(65, 0) and rf.unload_chunk(1, 0) and rf.gi_active_brick_count() == 63 and not rf.voxel_gi().has_brick(Vector3i(65, 0, 0)), "GI blocked-first unload no resurrection")
	rf.register_chunk(70, 0, Node3D.new(), PackedByteArray(), PackedByteArray(), PackedByteArray(), PackedByteArray(), mk_gi.call(70, [2, 0], 0.8))
	var p70_0 := rf.voxel_gi().get_brick_slot(Vector3i(70, 0, 0))
	check.call(rf.gi_active_brick_count() == 64 and p70_0 >= 0 and not rf.voxel_gi().has_brick(Vector3i(70, 2, 0)), "GI partial overflow keeps lowest coord")
	check.call(rf.unload_chunk(2, 0) and rf.gi_active_brick_count() == 64 and rf.voxel_gi().get_brick_slot(Vector3i(70, 0, 0)) == p70_0 and rf.voxel_gi().has_brick(Vector3i(70, 2, 0)), "GI partial refill preserves valid slot")
	rf.register_chunk(71, 0, Node3D.new(), PackedByteArray(), PackedByteArray(), PackedByteArray(), PackedByteArray(), mk_gi.call(71, [0], 0.5))
	var r_ext := AshfoxVoxelGi.new("high"); rf.register_voxel_gi(r_ext); rf.dispose()
	check.call(rf.voxel_gi() == null and rf._gi_blocked_chunks.is_empty() and r_ext.active_brick_count() == 64, "GI refill dispose keeps borrowed and clears blocked")
	r_ext.dispose()
	return "8:0:8"

static func _run_world_data_contract(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	var doc: Dictionary = data["worldData"].duplicate(true)
	for cm in doc.get("chunks", []):
		cm.erase("giBinPath"); cm.erase("giBrickCount"); cm.erase("voxelGi")
	var reordered: Dictionary = JSON.parse_string(JSON.stringify(doc))
	var before_worlds := runtime._worlds.size()
	var w := runtime.load_world_from_dict(reordered, "res://")
	check.call(w != null and _near(float(w.manifest["seaLevel"]), 2.0, 1e-5), "worldData seaLevel hydrated")
	check.call(bool(w.manifest["worldState"]["urbanStageLighting"]) == true, "urbanStageLighting hydrated")
	check.call(str(w.manifest["worldState"]["nightLights"][0]["id"]) == "lamp\"a", "escaped light id preserved")
	check.call(w.manifest["worldState"]["interiorLights"][0].has("enclosure"), "interior light enclosure preserved")
	check.call(w.manifest["worldState"]["subterraneanLights"].size() == 1, "subterranean light preserved")
	check.call(str(w.manifest["zones"][0]["name"]) == "zone\"a", "escaped zone name preserved")
	# Canopy acquired once, deduplicated across churn, released on dispose, reacquired on reload.
	var first_canopy := w.canopy()
	check.call(first_canopy != null and first_canopy.name == "world_canopy", "canopy GLB acquired at world scope")
	check.call(w.acquire_canopy() and w.canopy() == first_canopy, "acquire_canopy is idempotent")
	var extra_canopy := Node3D.new()
	check.call(not w.register_canopy(extra_canopy) and w.canopy() == first_canopy, "register_canopy rejects duplicate")
	extra_canopy.free()
	var count_canopy := func(node: Node) -> int:
		var n := 0
		for ch in node.get_children():
			if ch.name == "world_canopy": n += 1
		return n
	w.register_chunk(0, 0, Node3D.new()); w.unload_chunk(0, 0); w.register_chunk(0, 0, Node3D.new())
	check.call(count_canopy.call(w.root) == 1, "canopy survives chunk churn without duplication")
	# Life API exposes routes, stops, seat, pasture yard, radii, center, holds, phase and movement.
	var life: Dictionary = w.life()
	var res_loop: Dictionary = life["residents"][0]["loops"][0]
	check.call(res_loop["points"].size() == 2 and res_loop["stops"][0]["seat"].size() == 3, "life resident route and seat")
	var animal: Dictionary = life["animals"][0]
	check.call(str(animal["yard"]) == "pasture_north" and _near(float(animal["speedMps"]), 2.1, 1e-4) and animal["loops"].size() == 1, "life animal pasture and speed")
	var flock: Dictionary = life["flocks"][0]
	check.call(_near(float(flock["radius"]), 14.0, 1e-4) and flock["center"].size() == 3, "life flock radius and center")
	var veh: Dictionary = life["vehicles"][0]
	check.call(_near(float(veh["phase"]), 0.25, 1e-4) and veh["holds"].size() == 1 and veh["points"].size() == 2, "life vehicle route and holds")
	# Bad canopy path fails cleanly without push_error or duplicate.
	var bad_canopy := AshfoxRuntime.AshfoxWorldHandle.new({"id": "bad_c", "size": 64, "chunkSize": 32, "canopyFile": "../escape.glb", "heightBin": doc["heightBin"], "chunks": []}, "res://", null)
	check.call(not bad_canopy.acquire_canopy() and bad_canopy.canopy() == null, "traversal canopyFile rejected")
	bad_canopy.dispose()
	var miss_canopy := AshfoxRuntime.AshfoxWorldHandle.new({"id": "miss_c", "size": 64, "chunkSize": 32, "canopyFile": "raw/missing_canopy.glb", "heightBin": doc["heightBin"], "chunks": []}, "res://", null)
	check.call(not miss_canopy.acquire_canopy() and miss_canopy.canopy() == null, "missing canopyFile rejected")
	miss_canopy.dispose()
	# Malformed retained stage, lights, and life spatial/stage fields rejected.
	var bad_urban: Dictionary = doc.duplicate(true); bad_urban["worldState"]["urbanStageLighting"] = "yes"
	check.call(AshfoxRuntime.AshfoxWorldWire.manifest_error(bad_urban) != "", "reject non-bool urbanStageLighting")
	var bad_hex: Dictionary = doc.duplicate(true); bad_hex["worldState"]["timeStages"][0]["skyColor"] = "bad"
	check.call(AshfoxRuntime.AshfoxWorldWire.manifest_error(bad_hex) != "", "reject invalid stage hex color")
	var bad_stage_life: Dictionary = life.duplicate(true); bad_stage_life["flocks"][0]["stages"] = ["midnight"]
	check.call(not AshfoxRuntime.AshfoxLifeModels.read(bad_stage_life, "res://", {}), "reject invalid life stage")
	var bad_rad_life: Dictionary = life.duplicate(true); bad_rad_life["flocks"][0]["radius"] = -1.0
	check.call(not AshfoxRuntime.AshfoxLifeModels.read(bad_rad_life, "res://", {}), "reject negative flock radius")
	var bad_stop_life: Dictionary = life.duplicate(true); bad_stop_life["residents"][0]["loops"][0]["stops"][0]["at"] = 99
	check.call(not AshfoxRuntime.AshfoxLifeModels.read(bad_stop_life, "res://", {}), "reject out-of-range stop.at")
	var bad_center_life: Dictionary = life.duplicate(true); bad_center_life["flocks"][0]["center"] = [1, 2]
	check.call(not AshfoxRuntime.AshfoxLifeModels.read(bad_center_life, "res://", {}), "reject malformed flock center")
	# Water occupancy vs fallback height: dry cave below sea level, wet cell, shoreline, absent water.
	var cam := Camera3D.new(); runtime.add_child(cam)
	cam.global_position = Vector3(1.0, -5.0, 1.0)
	check.call(is_nan(w.sample_water_cell_y(cam.global_position)) and _near(w.update_underwater_optics(cam), 0.0, 1e-5), "absent water dry below sea level")
	w._ensure_water_grid(); w._mark_water_cell(8, 8, 2.0); w._rebuild_shore_map_texture()
	cam.global_position = Vector3(1.0, 1.0, 1.0)
	check.call(_near(w.sample_water_cell_y(cam.global_position), 2.0, 1e-5) and _near(w.update_underwater_optics(cam), 1.0, 1e-5), "wet cell submerged")
	cam.global_position = Vector3(1.0, 3.0, 1.0)
	check.call(_near(w.update_underwater_optics(cam), 0.0, 1e-5), "above wet cell dry")
	cam.global_position = Vector3(4.1, -5.0, 1.0)
	check.call(is_nan(w.sample_water_cell_y(cam.global_position)) and _near(w.update_underwater_optics(cam), 0.0, 1e-5), "dry cave/shoreline below sea level stays dry next to wet cell")
	check.call(_near(w.resolve_water_y_at(cam.global_position), 2.0, 1e-5), "fallback height stays separate from occupancy")
	cam.global_position = Vector3(999.0, -5.0, 1.0)
	check.call(is_nan(w.sample_water_cell_y(cam.global_position)) and _near(w.update_underwater_optics(cam), 0.0, 1e-5), "out-of-bounds stays dry")
	runtime.remove_child(cam); cam.free()
	w.dispose()
	check.call(w.canopy() == null and runtime._worlds.size() == before_worlds, "dispose releases canopy")
	var w2 := runtime.load_world_from_dict(doc, "res://")
	check.call(w2 != null and w2.canopy() != null and count_canopy.call(w2.root) == 1, "reload acquires single canopy")
	w2.dispose()
	var sd: Dictionary = doc.duplicate(true); sd["chunks"][0]["subBinPath"] = "m.sub.bin"; var sw := runtime.load_world_from_dict(sd, "res://")
	check.call(not bool(sw._validate_and_decode_chunk_sub(0, 0, sd["chunks"][0], PackedByteArray([66, 83, 85, 66, 1, 0, 2, 0, 0, 0, 0, 0]))["ok"]), "corrupt sub rejected")
	sw.dispose()
	return "2603:ok"

static func _run_pass(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	return "|".join(PackedStringArray([
		_run_points(check),
		_run_ambient_and_rain(runtime, data, check),
		_run_ambience_and_audio(runtime, data, check),
		_run_camera_and_world(runtime, data, check),
		_run_bake_water_ssr_and_depth(runtime, data, check),
		_run_voxel_gi(runtime, data, check),
		_run_world_data_contract(runtime, data, check),
	]))

static func run(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> void:
	var first := _run_pass(runtime, data, check)
	var second := _run_pass(runtime, data, check)
	check.call(first == second, "repeated native Godot conformance pass must be deterministic")
