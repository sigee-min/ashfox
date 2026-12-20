# Layer 3 Godot 4 adapter bridge: ShaderMaterial, SubViewport, DirectionalLight3D, Texture2DArray, MultiMeshInstance3D, AudioStreamPlayer3D, and Skeleton3D/AnimationPlayer pose hooks.
# @ashfox:adapter-runtime-start
func configure_audio_player(sound_id: String, player: AudioStreamPlayer3D, one_shot: bool = false) -> bool:
	var stream: AudioStream = _audio_stream(sound_id)
	if player == null or stream == null:
		return false
	if one_shot:
		stream = stream.duplicate() as AudioStream
	var v: Dictionary = _primary_variant(sound_id)
	if one_shot or not v.is_empty():
		var sr: float = float(v.get("sampleRate", 48000))
		var playback: Dictionary = v.get("playback", {})
		var is_loop: bool = not one_shot and playback.get("kind", "oneshot") == "loop"
		var loop_start: int = int(playback.get("startFrame", 0)) if is_loop else 0
		var loop_end: int = int(playback.get("endFrame", 0)) if is_loop else 0
		var loop_length: int = max(0, loop_end - loop_start)
		if stream is AudioStreamOggVorbis:
			stream.loop = is_loop
			stream.loop_offset = float(loop_start) / sr
			stream.set_meta("LOOPSTART", loop_start)
			stream.set_meta("LOOPLENGTH", loop_length)
		elif stream is AudioStreamWAV:
			stream.loop_mode = AudioStreamWAV.LOOP_FORWARD if is_loop else AudioStreamWAV.LOOP_DISABLED
			stream.loop_begin = loop_start
			stream.loop_end = loop_end
	player.stream = stream
	player.play()
	return true

func spawn_instanced(mesh: Mesh, transforms: Array, material: Material = null, parent: Node3D = null, capacity: int = -1) -> InstancedHandle:
	var multimesh := MultiMesh.new()
	multimesh.transform_format = MultiMesh.TRANSFORM_3D
	multimesh.mesh = mesh
	multimesh.instance_count = maxi(transforms.size(), capacity)
	for i in range(transforms.size()):
		multimesh.set_instance_transform(i, transforms[i])
	multimesh.visible_instance_count = transforms.size()
	var node := MultiMeshInstance3D.new()
	node.name = "AshfoxInstanced"
	node.multimesh = multimesh
	if material != null:
		node.material_override = material
	(parent if parent != null else self).add_child(node)
	return InstancedHandle.new(node, transforms.size())

func create_crowd_material(bat_tex: Texture2D, albedo_tex: Texture2D = null, norm_scale: Vector3 = Vector3.ONE, albedo_color: Color = Color.WHITE, shared_shader: Shader = null, transparency_mode: int = BaseMaterial3D.TRANSPARENCY_DISABLED, alpha_cutoff: float = 0.5, cull_mode: int = BaseMaterial3D.CULL_BACK) -> ShaderMaterial:
	var shader := shared_shader
	if shader == null:
		shader = Shader.new()
		shader.code = _build_crowd_shader_code(transparency_mode, cull_mode)
	var mat := ShaderMaterial.new()
	mat.shader = shader
	mat.set_shader_parameter("u_bat_tex", bat_tex)
	mat.set_shader_parameter("u_bat_norm_scale", norm_scale)
	mat.set_shader_parameter("u_albedo_color", albedo_color)
	mat.set_shader_parameter("u_alpha_cutoff", alpha_cutoff)
	if albedo_tex != null:
		mat.set_shader_parameter("u_albedo_tex", albedo_tex)
		mat.set_shader_parameter("u_has_albedo", true)
	return mat

static func _push_crowd_time(mats: Array, t: float) -> void:
	for m in mats:
		if m != null:
			m.set_shader_parameter("u_bat_time", t)
# @ashfox:adapter-runtime-end

# @ashfox:adapter-world-start
	static func _build_scatter_shader_mat(mat: Material) -> ShaderMaterial:
		if not (mat is BaseMaterial3D):
			return null
		var bm := mat as BaseMaterial3D
		var sh := Shader.new()
		sh.code = ASHFOX_WORLD_SCATTER_SHADER
		var sm := ShaderMaterial.new()
		sm.shader = sh
		sm.resource_name = bm.resource_name
		sm.set_shader_parameter("albedo_tex", bm.albedo_texture)
		sm.set_shader_parameter("normal_tex", bm.normal_texture)
		sm.set_shader_parameter("albedo_col", bm.albedo_color)
		return sm

	static func _actor_sampler(code: String, bm: BaseMaterial3D) -> String:
		var filters := ["filter_nearest", "filter_linear", "filter_nearest_mipmap", "filter_linear_mipmap", "filter_nearest_mipmap_anisotropic", "filter_linear_mipmap_anisotropic"]
		code = code.replace("filter_nearest_mipmap", filters[bm.texture_filter])
		if not bm.texture_repeat:
			code = code.replace("repeat_enable", "repeat_disable")
		return code

	static func _bind_actor_coverage(sm: ShaderMaterial, bm: BaseMaterial3D) -> void:
		_set_water_uniforms(sm, {
			"has_albedo": bm.albedo_texture != null,
			"albedo_tex": bm.albedo_texture,
			"albedo_col": bm.albedo_color,
			"actor_vertex_color": bm.vertex_color_use_as_albedo,
			"actor_uv_scale": Vector2(bm.uv1_scale.x, bm.uv1_scale.y),
			"actor_uv_offset": Vector2(bm.uv1_offset.x, bm.uv1_offset.y),
			"actor_alpha_cutoff": bm.alpha_scissor_threshold,
		})

	# Imported glTF PBR materials use one isolated actor variant per mesh/surface.
	func _build_actor_shader_mat(bm: BaseMaterial3D) -> ShaderMaterial:
		var code: String = _actor_sampler(ASHFOX_WORLD_SCATTER_SHADER.replace(", fog_disabled", "").replace("uniform vec4 albedo_col =", "uniform vec4 albedo_col : source_color ="), bm)
		if bm.cull_mode != BaseMaterial3D.CULL_BACK:
			code = code.replace("cull_back", "cull_disabled" if bm.cull_mode == BaseMaterial3D.CULL_DISABLED else "cull_front")
		var modes := PackedStringArray([["blend_mix", "blend_add", "blend_sub", "blend_mul", "blend_premul_alpha"][bm.blend_mode]])
		if bm.no_depth_test: modes.append("depth_test_disabled")
		if bm.depth_draw_mode == BaseMaterial3D.DEPTH_DRAW_ALWAYS: modes.append("depth_draw_always")
		elif bm.depth_draw_mode == BaseMaterial3D.DEPTH_DRAW_DISABLED: modes.append("depth_draw_never")
		if bm.shading_mode == BaseMaterial3D.SHADING_MODE_UNSHADED: modes.append("unshaded")
		var sm: ShaderMaterial = ScissorMaterial.new() if _is_scissor(bm) else ShaderMaterial.new()
		if sm is ScissorMaterial:
			sm.depth = _build_scissor_depth(bm)
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a; ALPHA_SCISSOR_THRESHOLD = actor_alpha_cutoff;")
		elif bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_HASH:
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a; ALPHA_HASH_SCALE = actor_alpha_hash_scale;")
		elif bm.transparency != BaseMaterial3D.TRANSPARENCY_DISABLED:
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a;")
			if bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_DEPTH_PRE_PASS: modes.append("depth_prepass_alpha")
		code = code.replace("render_mode ", "render_mode " + ", ".join(modes) + ", ")
		var sh := Shader.new()
		sh.code = code
		sm.shader = sh
		sm.resource_name = bm.resource_name
		sm.render_priority = bm.render_priority
		_bind_actor_coverage(sm, bm)
		_bind_actor_pbr(sm, bm)
		return sm

	static func _bind_actor_pbr(sm: ShaderMaterial, bm: BaseMaterial3D) -> void:
		# ORMMaterial3D reads G/B directly. Unit factors preserve those samples.
		var is_orm := bm is ORMMaterial3D
		var orm := is_orm and bm.orm_texture != null
		var src_orm: Texture2D = bm.orm_texture if orm else null
		_set_water_uniforms(sm, {
			"actor_material": true,
			"has_normal": bm.normal_enabled and bm.normal_texture != null,
			"normal_tex": bm.normal_texture,
			"actor_roughness": 1.0 if is_orm else bm.roughness,
			"actor_metallic": 1.0 if is_orm else bm.metallic,
			"actor_specular": bm.metallic_specular,
			"actor_normal_scale": bm.normal_scale,
			"actor_alpha_hash_scale": bm.alpha_hash_scale,
			"actor_metallic_tex": src_orm if orm else bm.metallic_texture,
			"actor_has_metallic_tex": orm or bm.metallic_texture != null,
			"actor_metallic_channel": BaseMaterial3D.TEXTURE_CHANNEL_BLUE if orm else bm.metallic_texture_channel,
			"actor_roughness_tex": src_orm if orm else bm.roughness_texture,
			"actor_has_roughness_tex": orm or bm.roughness_texture != null,
			"actor_roughness_channel": BaseMaterial3D.TEXTURE_CHANNEL_GREEN if orm else bm.roughness_texture_channel,
			"actor_emission_tex": bm.emission_texture,
			"actor_has_emission_tex": bm.emission_texture != null,
			"actor_emission": bm.emission if bm.emission_enabled else Color.BLACK,
			"actor_emission_energy": bm.emission_energy_multiplier if bm.emission_enabled else 0.0,
			"actor_emission_operator": bm.emission_operator,
			"actor_ao_tex": src_orm if orm else bm.ao_texture,
			"actor_has_ao": orm or (bm.ao_enabled and bm.ao_texture != null),
			"actor_ao_channel": BaseMaterial3D.TEXTURE_CHANNEL_RED if orm else bm.ao_texture_channel,
			"actor_ao_light_affect": bm.ao_light_affect,
		})

	func _actor_shader_exposure_binding(mat: ShaderMaterial) -> String:
		if mat.shader == null:
			return ""
		var uniforms: Dictionary = {}
		for uniform in mat.shader.get_shader_uniform_list():
			uniforms[uniform["name"]] = true
		if not uniforms.has("uAshfoxSurfaceWetness"):
			return ""
		if uniforms.has("entity_sky_exposure"):
			return "material"
		# Query the engine's actual instance-uniform ABI on this shader alone, not
		# the union of uniforms from unrelated surfaces of the actor mesh.
		var probe := MeshInstance3D.new()
		probe.mesh = BoxMesh.new()
		probe.material_override = mat
		var binding := ""
		for uniform in RenderingServer.instance_geometry_get_shader_parameter_list(probe.get_instance()):
			if uniform["name"] == "entity_sky_exposure":
				binding = "instance"
				break
		probe.free()
		return binding

	func _bind_actor_mesh_wetness(mi: MeshInstance3D, exposure: float) -> void:
		if mi.mesh == null:
			_release_actor_mesh(mi)
			return
		# Variants and their binding modes live on the entity mesh.
		var owned: Dictionary = mi.get_meta("ashfox_actor_wet_variants", {})
		var count: int = 1 if mi.material_override != null else mi.mesh.get_surface_count()
		for surface in owned.keys():
			if surface >= count:
				_release_point_receiver(owned[surface].get("material") as ShaderMaterial)
				owned.erase(surface)
		for surface in range(count):
			var mat := mi.get_active_material(surface)
			var entry: Dictionary = owned.get(surface, {})
			var is_new: bool = not entry.has("material") or entry["material"] != mat
			if is_new:
				_release_caster(mi.get_instance_id())
				_release_point_receiver(entry.get("material") as ShaderMaterial)
				var binding := ""
				if mat is BaseMaterial3D:
					mat = _build_actor_shader_mat(mat)
					binding = "instance"
				elif mat is ShaderMaterial:
					binding = _actor_shader_exposure_binding(mat)
					if not binding.is_empty():
						mat = mat.duplicate() as ShaderMaterial
				entry = {"material": mat, "binding": binding}
				owned[surface] = entry
				if binding.is_empty():
					if mat is ShaderMaterial:
						push_warning("Ashfox actor shader does not expose the wetness material ABI")
					continue
				if mi.material_override != null:
					mi.material_override = mat
				else:
					mi.set_surface_override_material(surface, mat)
			var shader_mat := mat as ShaderMaterial
			if entry["binding"] == "instance":
				mi.set_instance_shader_parameter("entity_sky_exposure", exposure)
			elif entry["binding"] == "material":
				shader_mat.set_shader_parameter("entity_sky_exposure", exposure)
			else:
				continue
			_track_point_receiver(shader_mat)
			_apply_wetness_params_to_mat(shader_mat)
			if is_new:
				_apply_shore_params_to_mat(shader_mat)
		mi.set_meta("ashfox_actor_wet_variants", owned)

	static func _bind_flora_pbr(sm: ShaderMaterial, bm: BaseMaterial3D) -> void:
		# ORMMaterial3D reads R/G/B directly. Unit factors preserve those samples.
		var is_orm := bm is ORMMaterial3D
		var orm := is_orm and bm.orm_texture != null
		var src_orm: Texture2D = bm.orm_texture if orm else null
		_set_water_uniforms(sm, {
			"uv_scale": Vector2(bm.uv1_scale.x, bm.uv1_scale.y),
			"uv_offset": Vector2(bm.uv1_offset.x, bm.uv1_offset.y),
			"has_normal": bm.normal_enabled and bm.normal_texture != null,
			"normal_tex": bm.normal_texture,
			"normal_scale": bm.normal_scale,
			"rough_val": 1.0 if is_orm else bm.roughness,
			"metal_val": 1.0 if is_orm else bm.metallic,
			"ao_light_affect": bm.ao_light_affect,
			"has_rough_tex": orm or bm.roughness_texture != null,
			"rough_tex": src_orm if orm else bm.roughness_texture,
			"rough_channel": BaseMaterial3D.TEXTURE_CHANNEL_GREEN if orm else bm.roughness_texture_channel,
			"has_metal_tex": orm or bm.metallic_texture != null,
			"metal_tex": src_orm if orm else bm.metallic_texture,
			"metal_channel": BaseMaterial3D.TEXTURE_CHANNEL_BLUE if orm else bm.metallic_texture_channel,
			"has_ao_tex": orm or (bm.ao_enabled and bm.ao_texture != null),
			"ao_tex": src_orm if orm else bm.ao_texture,
			"ao_channel": BaseMaterial3D.TEXTURE_CHANNEL_RED if orm else bm.ao_texture_channel,
		})

	func _build_flora_shader_mat(mat: Material, is_ground: bool = true, is_leaf_block: bool = false, sun_dir: Vector3 = Vector3.ZERO) -> ShaderMaterial:
		if not (mat is BaseMaterial3D):
			return null
		var bm := mat as BaseMaterial3D
		var sh := Shader.new()
		var code := ASHFOX_WORLD_FLORA_SHADER
		if _tier.msaaSamples >= 2 and _tier.alphaToCoverage:
			# ShaderMaterial equivalent of BaseMaterial3D.alpha_antialiasing_mode.
			code = code.replace("render_mode ", "render_mode alpha_to_coverage, ")
			code = code.replace("// coverage", "ALPHA_ANTIALIASING_EDGE = alpha_cut * 0.5; ALPHA_TEXTURE_COORDINATE = uv * vec2(textureSize(albedo_tex, 0));")
		sh.code = code
		var sm := ShaderMaterial.new()
		sm.shader = sh
		sm.resource_name = bm.resource_name
		sm.set_shader_parameter("albedo_tex", bm.albedo_texture)
		sm.set_shader_parameter("albedo_col", bm.albedo_color)
		sm.set_shader_parameter("alpha_cut", 0.5)
		_bind_flora_pbr(sm, bm)
		var base_amp := float(WEATHER_TUNING.floraGroundAmp if is_ground else WEATHER_TUNING.floraCanopyAmp)
		sm.set_meta("ashfox_flora_amp", base_amp)
		sm.set_shader_parameter("flora_amp", clampf(base_amp * _wind_speed, 0.0, WEATHER_TUNING.floraMaxAmp))
		sm.set_shader_parameter("flora_freq", WEATHER_TUNING.floraGroundFreq if is_ground else WEATHER_TUNING.floraCanopyFreq)
		sm.set_shader_parameter("sun_dir", sun_dir.normalized())
		return sm

	func _apply_aerial_params_to_mat(sm: ShaderMaterial) -> void:
		var mist: Dictionary = _look.get("valleyMist", {})
		_set_water_uniforms(sm, {
			"uCloudCoverage": _look.clouds.coverage,
			"uCloudDensity": _cloud_density,
			"uCloudContrast": _cloud_contrast,
			"uSkyIrradiance": Vector3(_look.skyBounceRgb[0], _look.skyBounceRgb[1], _look.skyBounceRgb[2]),
			"uDaylight": clampf((rad_to_deg(asin(_aerial_sun_dir.y)) + 6.0) / 24.0, 0, 1),
			"sun_dir": _aerial_sun_dir, "sun_color": _aerial_sun_color,
			"sky_color": _aerial_sky_color, "horizon_color": _aerial_horizon_color,
			"aerial_horizon_base": _aerial_horizon_base,
			"aerial_horizon_rayleigh": _aerial_horizon_rayleigh,
			"aerial_horizon_mie": _aerial_horizon_mie,
			"aerial_upper_rayleigh": _aerial_upper_rayleigh,
			"fog_density": _aerial_fog_density,
			"block_light_rgb": _rgb8(_look.blockLightRgb),
			"block_light_gain": _block_gain, "stage_light_scale": _stage_scale,
			"fog_height_falloff": _look.fogHeightFalloff,
			"fog_ref_y": manifest.get("seaLevel", 0.0),
			"valley_mist": Vector2(mist.get("altitude", 0), mist.get("density", 0) * WORLD_ATMO_TUNING.valleyMistExtinctionScale),
		})
		if sm.has_meta("ashfox_flora_amp"):
			sm.set_shader_parameter("flora_amp", clampf(float(sm.get_meta("ashfox_flora_amp")) * _wind_speed, 0.0, WEATHER_TUNING.floraMaxAmp))

	func _apply_wetness_params_to_mat(sm: ShaderMaterial) -> void:
		_set_water_uniforms(sm, {"uAshfoxRainIntensity": _wet_rain_intensity, "uAshfoxSurfaceWetness": _wet_surface, "uAshfoxPuddleCoverage": _wet_puddle, "uAshfoxRippleTime": _wet_ripple_time, "uAshfoxRippleRate": _wet_ripple_rate})

	func _apply_shore_params_to_mat(sm: ShaderMaterial) -> void:
		_set_water_uniforms(sm, {"shore_map": _shore_tex, "shore_bounds": _shore_bounds, "shore_range": _shore_range})

	func _bind_water_receiver(sm: ShaderMaterial) -> void:
		_bind_sub_shader_params(sm)
		sm.set_shader_parameter("water_time", _motion_seconds())

	func _apply_crowd_wetness(sm: ShaderMaterial) -> void:
		_apply_wetness_params_to_mat(sm)
		sm.set_shader_parameter("has_sky_exposure", 1.0)

	# Compact in place while delivering a whole batch or a direct uniform write.
	static func _deliver(items: Array, batch: Callable, param: String = "", value: Variant = null) -> void:
		var grouped := not batch.is_null()
		var kept := 0
		for i in range(items.size()):
			var item = items[i]
			if not is_instance_valid(item) or (item is CrowdHandle and not is_instance_valid(item.node)):
				continue
			if kept != i:
				items[kept] = item
			kept += 1
			if grouped:
				batch.call(item)
			elif item is BaseMaterial3D:
				item.uv1_offset.y = value
			else:
				item.set_shader_parameter(param, value)
		if kept != items.size():
			items.resize(kept)

	func _push_flora_param(param: String, val: Variant) -> void:
		_deliver(_flora_mats, Callable(), param, val)

	static func _set_water_uniforms(sm: ShaderMaterial, params: Dictionary) -> void:
		for key in params:
			sm.set_shader_parameter(key, params[key])

	var _terrain_mid_material: ShaderMaterial
	var _terrain_far_material: ShaderMaterial
	var _terrain_surfaces: Array[Dictionary] = []
	var _terrain_last_pom_steps: int = -1
	var _terrain_last_pom_shadow_steps: int = -1
	var _terrain_last_proj_scale_px: float = -1.0

	func _new_terrain_variant(code: String) -> ShaderMaterial:
		var sm := ShaderMaterial.new()
		sm.shader = Shader.new()
		sm.shader.code = code
		_track_point_receiver(sm)
		_track_terrain_arr_mat(sm)
		return sm

	func _ensure_terrain_variants() -> void:
		if _terrain_material != null and _terrain_mid_material != null and _terrain_far_material != null:
			return
		if _terrain_material == null:
			_terrain_mid_material = null
			_terrain_far_material = null
			_terrain_surfaces.clear()
			_terrain_last_pom_steps = -1
			_terrain_last_pom_shadow_steps = -1
			_terrain_last_proj_scale_px = -1.0
			_terrain_material = _new_terrain_variant(ASHFOX_TERRAIN_ARRAY_SHADER)
		if _terrain_mid_material == null:
			_terrain_mid_material = _new_terrain_variant(ASHFOX_TERRAIN_ARRAY_MID_SHADER)
		if _terrain_far_material == null:
			_terrain_far_material = _new_terrain_variant(ASHFOX_TERRAIN_ARRAY_FAR_SHADER)
		_sync_terrain_quality()

	func _sync_terrain_quality() -> void:
		var steps := int(_tier.pomSteps)
		var shadow_steps := int(_tier.pomShadowSteps)
		if steps == _terrain_last_pom_steps and shadow_steps == _terrain_last_pom_shadow_steps:
			return
		_terrain_last_pom_steps = steps
		_terrain_last_pom_shadow_steps = shadow_steps
		for sm in [_terrain_material, _terrain_mid_material, _terrain_far_material]:
			if sm == null:
				continue
			sm.set_shader_parameter("pom_steps", steps)
			sm.set_shader_parameter("pom_shadow_steps", shadow_steps)
			_surface_quality(sm)

	func _extract_surface_relief_meta(mi: MeshInstance3D, surface: int, atlas: Dictionary) -> Dictionary:
		var refs := PackedInt32Array()
		var borders := PackedInt32Array()
		var local_depths := PackedFloat32Array()
		var raw_depths = atlas.get("pomDepthM", [])
		if raw_depths is Array and not raw_depths.is_empty():
			local_depths = PackedFloat32Array(raw_depths)
		var raw_layers = atlas.get("layers", [])
		if raw_layers is Array:
			borders.resize(raw_layers.size())
			for i in range(raw_layers.size()):
				var row = raw_layers[i]
				borders[i] = int(row.get("borderLayer", -1)) if row is Dictionary else -1
		if mi.mesh is ArrayMesh and surface >= 0 and surface < mi.mesh.get_surface_count():
			var arrays := (mi.mesh as ArrayMesh).surface_get_arrays(surface)
			if arrays.size() > Mesh.ARRAY_TEX_UV2 and arrays[Mesh.ARRAY_TEX_UV2] is PackedVector2Array:
				var uv2: PackedVector2Array = arrays[Mesh.ARRAY_TEX_UV2]
				var seen := {}
				for p in uv2:
					var idx := clampi(int(floor(p.y * 255.0 + 0.5)), 0, 255)
					if not seen.has(idx):
						seen[idx] = true
						refs.append(idx)
		return {"mi": mi, "surface": surface, "refs": refs, "borders": borders, "local_depths": local_depths, "max_relief": 0.0, "atlas_ref": null, "depths_size": -1}

	func _refresh_surface_relief(entry: Dictionary) -> float:
		var has_world := terrain_relief_depths_m.size() > 0
		var depths: PackedFloat32Array = terrain_relief_depths_m if has_world else entry["local_depths"]
		var dsize := depths.size()
		if int(entry["depths_size"]) == dsize and (not has_world or entry["atlas_ref"] == _terrain_atlas):
			return float(entry["max_relief"])
		entry["depths_size"] = dsize
		entry["atlas_ref"] = _terrain_atlas if has_world else null
		var max_d := 0.0
		if dsize > 0:
			var refs: PackedInt32Array = entry["refs"]
			if refs.is_empty():
				for i in range(dsize):
					max_d = maxf(max_d, depths[i])
			else:
				max_d = AshfoxDepthSurface.compute_tile_max_relief_depth(depths, refs, entry["borders"])
		entry["max_relief"] = max_d
		return max_d

	static func _aabb_distance(box: AABB, pt: Vector3) -> float:
		var end := box.position + box.size
		return pt.distance_to(Vector3(clampf(pt.x, box.position.x, end.x), clampf(pt.y, box.position.y, end.y), clampf(pt.z, box.position.z, end.z)))

	func _track_terrain_surface(mi: MeshInstance3D, surface: int, atlas: Dictionary) -> void:
		var entry := _extract_surface_relief_meta(mi, surface, atlas)
		_terrain_surfaces.append(entry)
		var active_cam: Camera3D = null
		if root != null and root.is_inside_tree():
			var vp := root.get_viewport()
			active_cam = vp.get_camera_3d() if vp != null else null
		if active_cam != null:
			_apply_terrain_surface_variant(entry, active_cam.global_position, active_cam)
		else:
			mi.set_surface_override_material(surface, _terrain_far_material)

	func _sync_terrain_cam_proj(cam: Camera3D) -> Vector3:
		var vp_h := 0.0
		var proj11 := 0.0
		var is_ortho := 0.0
		if cam != null:
			var vp := cam.get_viewport()
			if vp == null and root != null and root.is_inside_tree():
				vp = root.get_viewport()
			if vp != null:
				vp_h = float(vp.get_visible_rect().size.y)
			proj11 = absf(cam.get_camera_projection().y.y)
			is_ortho = 1.0 if cam.projection == Camera3D.PROJECTION_ORTHOGONAL else 0.0
		var proj_scale_px := 0.5 * vp_h * proj11
		if proj_scale_px != _terrain_last_proj_scale_px:
			_terrain_last_proj_scale_px = proj_scale_px
			if _terrain_material != null:
				_terrain_material.set_shader_parameter("pom_proj_scale_px", proj_scale_px)
			if _terrain_mid_material != null:
				_terrain_mid_material.set_shader_parameter("pom_proj_scale_px", proj_scale_px)
		return Vector3(vp_h, proj11, is_ortho)

	func _apply_terrain_surface_variant(entry: Dictionary, cam_pos: Vector3, cam: Camera3D) -> void:
		var proj := _sync_terrain_cam_proj(cam)
		var mi: MeshInstance3D = entry["mi"]
		AshfoxDepthSurface.select_terrain_variant(
			mi,
			int(entry["surface"]),
			_terrain_material,
			_terrain_mid_material,
			_terrain_far_material,
			_aabb_distance(mi.global_transform * mi.get_aabb(), cam_pos),
			_refresh_surface_relief(entry),
			proj.x,
			proj.y,
			AshfoxDepthSurface.POM_DEPTH_SWITCH_START_M,
			AshfoxDepthSurface.POM_DEPTH_SWITCH_END_M,
			proj.z > 0.5,
			int(_tier.pomSteps) > 0
		)

	func _update_terrain_variants(cam_pos: Vector3, cam: Camera3D = null) -> void:
		if _disposed:
			return
		if _terrain_material == null:
			_terrain_mid_material = null
			_terrain_far_material = null
			_terrain_surfaces.clear()
			return
		if _terrain_surfaces.is_empty():
			return
		_sync_terrain_quality()
		var resolved_cam := cam
		if resolved_cam == null and root != null and root.is_inside_tree():
			var vp := root.get_viewport()
			resolved_cam = vp.get_camera_3d() if vp != null else null
		var proj := _sync_terrain_cam_proj(resolved_cam)
		var pom_enabled := int(_tier.pomSteps) > 0
		var is_ortho := proj.z > 0.5
		var kept := 0
		for i in range(_terrain_surfaces.size()):
			var entry: Dictionary = _terrain_surfaces[i]
			var mi = entry["mi"]
			if not is_instance_valid(mi) or mi.is_queued_for_deletion():
				continue
			if kept != i:
				_terrain_surfaces[kept] = entry
			kept += 1
			AshfoxDepthSurface.select_terrain_variant(
				mi,
				int(entry["surface"]),
				_terrain_material,
				_terrain_mid_material,
				_terrain_far_material,
				_aabb_distance(mi.global_transform * mi.get_aabb(), cam_pos),
				_refresh_surface_relief(entry),
				proj.x,
				proj.y,
				AshfoxDepthSurface.POM_DEPTH_SWITCH_START_M,
				AshfoxDepthSurface.POM_DEPTH_SWITCH_END_M,
				is_ortho,
				pom_enabled
			)
		if kept != _terrain_surfaces.size():
			_terrain_surfaces.resize(kept)

	func _push_water_param(param: String, val: Variant) -> void:
		_deliver(_water_shader_mats, Callable(), param, val)

# @ashfox:terrain
# @ashfox:adapter-world-end

# @ashfox:adapter-actor-start
func _ensure_audio_player() -> AudioStreamPlayer3D:
	if _audio_player == null:
		_audio_player = AudioStreamPlayer3D.new()
		_audio_player.name = "AshfoxAudio"
		_audio_player.max_polyphony = 4
		add_child(_audio_player)
	return _audio_player

func _evaluate_pose() -> void:
	if _clip_name.is_empty() or not _anim_player.has_animation(_clip_name):
		return
	if _anim_player.current_animation != _clip_name:
		_anim_player.play(_clip_name)
	_anim_player.seek(_clip_time, true)
# @ashfox:adapter-actor-end
