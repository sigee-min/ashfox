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

	# AmbientVolume.has_light header validation.
	check.call(not AshfoxRuntime.AmbientVolume.has_light(PackedFloat32Array()), "empty volume has no light")
	var short_buf := PackedFloat32Array()
	short_buf.resize(51)
	check.call(not AshfoxRuntime.AmbientVolume.has_light(short_buf), "sub-sized volume has no light")
	var dark_buf := PackedFloat32Array()
	dark_buf.resize(52)
	check.call(not AshfoxRuntime.AmbientVolume.has_light(dark_buf), "zero volume has no light")
	var sun_buf := dark_buf.duplicate()
	sun_buf[43] = 0.5
	check.call(AshfoxRuntime.AmbientVolume.has_light(sun_buf), "sun power lights volume")
	var halo_buf := dark_buf.duplicate()
	halo_buf[50] = 1.0
	check.call(AshfoxRuntime.AmbientVolume.has_light(halo_buf), "halo count lights volume")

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

	# Float32 precision boundary in CameraPost._history_reset across 2^24.
	var view := {"generation": -1}
	for gen in [16777215, 16777216, 16777217, 16777218]:
		var reset := AshfoxRuntime.CameraPost._history_reset(view, gen)
		check.call(reset == 1.0, "CameraPost._history_reset triggers on generation change %d" % gen)
		check.call(AshfoxRuntime.CameraPost._history_reset(view, gen) == 0.0, "CameraPost._history_reset holds steady on same generation %d" % gen)

	# Real WorldEnvironment, Compositor, Camera3D, apply_glb_camera & _worlds lifecycle.
	var view_data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://view.json"))
	var doc: Dictionary = data["manifest"].duplicate(true)
	var before_worlds := runtime._worlds.size()
	var world := runtime.load_world_from_dict(doc)
	check.call(runtime._worlds.size() == before_worlds + 1, "world registered in runtime._worlds")
	var host := WorldEnvironment.new()
	var orig_comp := Compositor.new()
	host.compositor = orig_comp
	var cam := Camera3D.new()
	cam.fov = 75.0
	var orig_attr := CameraAttributesPractical.new()
	cam.attributes = orig_attr
	runtime.add_child(cam)
	world.configure_world_atmosphere(null, host)
	var cam_bytes := FileAccess.get_file_as_bytes("res://raw/camera.glb")
	check.call(world.apply_glb_camera(cam_bytes), "apply_glb_camera accepts compiled camera.glb")
	check.call(world.apply_glb_look(cam_bytes), "apply_glb_look accepts compiled camera.glb")
	world._update_view(0.016, Vector3.ZERO, cam)
	check.call(_near(cam.fov, float(view_data["fov"]), 1e-4), "apply_glb_camera sets camera FOV")
	check.call(cam.attributes != orig_attr, "view update installs practical attributes")
	check.call(not world.apply_glb_camera(PackedByteArray([1, 2, 3])), "reject malformed camera GLB")
	check.call(not world.apply_glb_camera(FileAccess.get_file_as_bytes("res://raw/chunk.glb")), "reject GLB without extras.ashfox.camera")
	world._detach_camera()
	world._restore_lens()
	check.call(cam.attributes == orig_attr and _near(cam.fov, 75.0, 1e-4), "detach/restore camera lens")
	world.dispose()
	world.dispose()
	check.call(runtime._worlds.size() == before_worlds, "double dispose cleans _worlds once")
	check.call(host.compositor == orig_comp, "dispose restores compositor")
	check.call(not world.apply_glb_camera(cam_bytes), "disposed world rejects apply_glb_camera")
	runtime.remove_child(cam)
	cam.free()
	host.free()
	digest.append("%.2f:%d" % [float(view_data["fov"]), cases["valid"].size()])
	return ",".join(digest)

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
	world.dispose()

	# SsrPlan & WaterSurface native packing.
	var plan := AshfoxRuntime.SsrPlan.new(Vector2i(1280, 720), AshfoxRuntime.LOOK_QUALITY_TIERS["high"])
	var proj := Projection.create_perspective(60.0, 16.0 / 9.0, 0.25, 200.0)
	var inv_bytes := plan.inverse_projection(proj)
	var param_bytes := plan.parameters(proj, Vector3.UP)
	AshfoxRuntime.SsrPlan.set_stage(param_bytes, 2)
	var cam_ubo := plan.receiver_camera(proj, Transform3D(Basis.IDENTITY, Vector3(1, 2, 3)), Vector3(0.5, 1.0, 2.0))
	check.call(inv_bytes.size() == 64 and param_bytes.size() == 96 and param_bytes.decode_s32(80) == 2 and cam_ubo.size() == 128, "SsrPlan binary uniform blocks")

	var wmi := MeshInstance3D.new()
	var wmesh := ArrayMesh.new()
	var warrays := []
	warrays.resize(Mesh.ARRAY_MAX)
	warrays[Mesh.ARRAY_VERTEX] = PackedVector3Array([Vector3.ZERO, Vector3.RIGHT, Vector3.FORWARD])
	warrays[Mesh.ARRAY_NORMAL] = PackedVector3Array([Vector3.UP, Vector3.UP, Vector3.UP])
	warrays[Mesh.ARRAY_CUSTOM1] = PackedFloat32Array([0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0])
	warrays[Mesh.ARRAY_CUSTOM2] = PackedFloat32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
	var wflags := Mesh.ARRAY_FORMAT_VERTEX | Mesh.ARRAY_FORMAT_NORMAL | Mesh.ARRAY_FORMAT_CUSTOM1 | Mesh.ARRAY_FORMAT_CUSTOM2 | (Mesh.ARRAY_CUSTOM_RGBA_FLOAT << Mesh.ARRAY_FORMAT_CUSTOM1_SHIFT) | (Mesh.ARRAY_CUSTOM_RGBA_FLOAT << Mesh.ARRAY_FORMAT_CUSTOM2_SHIFT)
	wmesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, warrays, [], {}, wflags)
	wmi.mesh = wmesh
	runtime.add_child(wmi)
	var ws := AshfoxRuntime.WaterSurface.new(wmi, 0, m0)
	check.call(ws.count == 3 and ws.geometry.size() > 0 and ws.ripple == tex_a, "WaterSurface packs geometry and ripple map")
	runtime.remove_child(wmi)
	wmi.free()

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

	digest.append("%d:%d:%d" % [decoded.size(), plan.top, ws.geometry.size()])
	return ",".join(digest)

static func _run_pass(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> String:
	return "|".join(PackedStringArray([
		_run_points(check),
		_run_ambient_and_rain(runtime, data, check),
		_run_ambience_and_audio(runtime, data, check),
		_run_camera_and_world(runtime, data, check),
		_run_bake_water_ssr_and_depth(runtime, data, check),
	]))

static func run(runtime: AshfoxRuntime, data: Dictionary, check: Callable) -> void:
	var first := _run_pass(runtime, data, check)
	var second := _run_pass(runtime, data, check)
	check.call(first == second, "repeated native Godot conformance pass must be deterministic")
