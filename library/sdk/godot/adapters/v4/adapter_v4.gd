# Layer 3 Godot 4 adapter bridge: ShaderMaterial, SubViewport, DirectionalLight3D, WorldEnvironment, Texture2DArray, MultiMeshInstance3D, AudioStreamPlayer3D, and Skeleton3D/AnimationPlayer pose hooks.
# @ashfox:adapter-runtime-start
func configure_audio_player(sound_id: String, player: AudioStreamPlayer3D) -> bool:
	if player == null or not _audio_streams.has(sound_id):
		return false
	var stream: AudioStream = _audio_streams[sound_id]
	var entry: Dictionary = _assets_by_id.get(sound_id, {})
	var variants: Array = entry.get("variants", [])
	if variants.size() > 0:
		var v: Dictionary = variants[0]
		var sr: float = float(v.get("sampleRate", 48000))
		var playback: Dictionary = v.get("playback", {})
		var is_loop: bool = playback.get("kind", "oneshot") == "loop"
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

	func _build_actor_shader_mat(bm: BaseMaterial3D) -> ShaderMaterial:
		var code: String = ASHFOX_WORLD_SCATTER_SHADER
		if bm.cull_mode == BaseMaterial3D.CULL_DISABLED:
			code = code.replace("cull_back", "cull_disabled")
		elif bm.cull_mode == BaseMaterial3D.CULL_FRONT:
			code = code.replace("cull_back", "cull_front")
		if bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR or bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_HASH:
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a; ALPHA_SCISSOR_THRESHOLD = actor_alpha_cutoff;")
		elif bm.transparency != BaseMaterial3D.TRANSPARENCY_DISABLED:
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a;")
		var sh := Shader.new()
		sh.code = code
		var sm := ShaderMaterial.new()
		sm.shader = sh
		sm.resource_name = bm.resource_name
		sm.set_shader_parameter("actor_material", true)
		sm.set_shader_parameter("has_albedo", bm.albedo_texture != null)
		sm.set_shader_parameter("has_normal", bm.normal_enabled and bm.normal_texture != null)
		sm.set_shader_parameter("albedo_tex", bm.albedo_texture)
		sm.set_shader_parameter("normal_tex", bm.normal_texture)
		sm.set_shader_parameter("albedo_col", bm.albedo_color)
		sm.set_shader_parameter("actor_roughness", bm.roughness)
		sm.set_shader_parameter("actor_metallic", bm.metallic)
		sm.set_shader_parameter("actor_normal_scale", bm.normal_scale)
		sm.set_shader_parameter("actor_alpha_cutoff", bm.alpha_scissor_threshold)
		return sm

	func _bind_actor_mesh_wetness(mi: MeshInstance3D, exposure: float) -> void:
		if mi.mesh == null:
			return
		for surface in range(mi.mesh.get_surface_count()):
			var mat := mi.get_active_material(surface)
			if mat is BaseMaterial3D:
				mat = _build_actor_shader_mat(mat)
				if mi.material_override != null:
					mi.material_override = mat
				else:
					mi.set_surface_override_material(surface, mat)
			if mat is ShaderMaterial:
				_apply_wetness_params_to_mat(mat)
		mi.set_instance_shader_parameter("entity_sky_exposure", exposure)

	static func _build_flora_shader_mat(mat: Material, is_ground: bool = true, is_leaf_block: bool = false, sun_dir: Vector3 = Vector3(0.45, 0.78, -0.42)) -> ShaderMaterial:
		if not (mat is BaseMaterial3D):
			return null
		var bm := mat as BaseMaterial3D
		var sh := Shader.new()
		sh.code = ASHFOX_WORLD_FLORA_SHADER.replace("cull_disabled", "cull_back") if is_leaf_block else ASHFOX_WORLD_FLORA_SHADER
		var sm := ShaderMaterial.new()
		sm.shader = sh
		sm.resource_name = bm.resource_name
		sm.set_shader_parameter("albedo_tex", bm.albedo_texture)
		sm.set_shader_parameter("albedo_col", bm.albedo_color)
		sm.set_shader_parameter("alpha_cut", (bm.alpha_scissor_threshold if bm.alpha_scissor_threshold > 0.0 else 0.5) if is_leaf_block else bm.alpha_scissor_threshold)
		sm.set_shader_parameter("rough_val", bm.roughness)
		sm.set_shader_parameter("flora_amp", 0.09 if is_ground else 0.10)
		sm.set_shader_parameter("flora_freq", 1.45 if is_ground else 1.15)
		sm.set_shader_parameter("sun_dir", sun_dir.normalized())
		return sm

	func _ensure_cloud_lut() -> void:
		if _cloud_lut == null:
			_cloud_lut = AshfoxWorldBatch.build_cloud_lut_texture()
		if _sky_mat != null:
			_sky_mat.set_shader_parameter("cloud_lut", _cloud_lut)

	func configure_world_atmosphere(sun_light: DirectionalLight3D = null, world_env: WorldEnvironment = null, sky_shader: Shader = null) -> void:
		_sun_light = sun_light
		_world_env = world_env
		if _sky_mat == null and sky_shader != null:
			_sky_mat = ShaderMaterial.new()
			_sky_mat.shader = sky_shader
		_ensure_cloud_lut()
		if _world_env != null:
			if _world_env.environment == null:
				_world_env.environment = Environment.new()
			var env := _world_env.environment
			env.background_mode = Environment.BG_SKY
			if _sky_mat != null:
				var sky := Sky.new()
				sky.sky_material = _sky_mat
				env.sky = sky
			env.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
			env.ambient_light_sky_contribution = 0.85
			env.ssao_enabled = true
			env.ssao_radius = 1.35
			env.ssao_intensity = 1.45
			env.ssao_detail = 0.65
			env.glow_enabled = true
			env.glow_intensity = 0.28
			env.glow_bloom = ASHFOX_ATMO_BLOOM_STRENGTH
			env.glow_hdr_threshold = ASHFOX_ATMO_BLOOM_THRESHOLD
			env.tonemap_mode = Environment.TONE_MAPPER_ACES
			env.tonemap_exposure = ASHFOX_ATMO_ACES_EXPOSURE
			env.adjustment_enabled = true
			env.adjustment_contrast = ASHFOX_ATMO_GRADE_CONTRAST
			env.adjustment_saturation = ASHFOX_ATMO_GRADE_SATURATION
		if _sun_light != null:
			_sun_light.shadow_enabled = true
			_sun_light.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_2_SPLITS
			_sun_light.directional_shadow_max_distance = 145.0
			_sun_light.directional_shadow_split_1 = 0.22
			_sun_light.directional_shadow_blend_splits = true
			_sun_light.shadow_bias = 0.02
			_sun_light.shadow_normal_bias = 0.45
		_apply_atmosphere_stage()

	func _apply_atmosphere_stage() -> void:
		var st := _resolve_active_stage()
		var el_deg: float = float(st.get("sunElevationDeg", ASHFOX_ATMO_FALLBACK_SUN_EL_DEG))
		var az_deg: float = float(st.get("sunAzimuthDeg", ASHFOX_ATMO_FALLBACK_SUN_AZ_DEG))
		var daylight: float = clampf((el_deg + 6.0) / 24.0, 0.0, 1.0)
		var light_el: float = el_deg if el_deg >= 0.0 else maxf(18.0, -el_deg + 10.0)
		var az: float = deg_to_rad(az_deg)
		var el: float = deg_to_rad(light_el)
		var true_el: float = deg_to_rad(el_deg)
		var light_dir := Vector3(sin(az) * cos(el), sin(el), cos(az) * cos(el)).normalized()
		var sun_dir := Vector3(sin(az) * cos(true_el), sin(true_el), cos(az) * cos(true_el)).normalized()
		var warmth: float = 1.0 - clampf((light_el - 12.0) / 42.0, 0.0, 1.0)
		var sun_col := Color("#fff5e4").lerp(Color("#ffba73"), warmth * 0.72)
		if daylight < 1.0:
			sun_col = Color("#9ab0e6").lerp(sun_col, daylight)
		var sun_int: float = lerpf(ASHFOX_ATMO_SUN_NIGHT_INTENSITY, ASHFOX_ATMO_SUN_DAY_INTENSITY + (1.0 - warmth) * 0.45, daylight)
		var zenith := Color(str(st.get("skyColor", ASHFOX_ATMO_FALLBACK_SKY_COLOR))) * 0.94
		var horizon := Color(str(st.get("horizonColor", ASHFOX_ATMO_FALLBACK_HORIZON_COLOR)))
		var haze := Color(str(st.get("fogColor", ASHFOX_ATMO_FALLBACK_FOG_COLOR))).lerp(horizon, 0.32)
		if _sun_light != null:
			_sun_light.light_color = sun_col
			_sun_light.light_energy = sun_int
			_sun_light.look_at_from_position(light_dir * 200.0, Vector3.ZERO, Vector3.UP)
		var aerial_sun_col := sun_col * (0.2 + 0.8 * daylight)
		var fog_dens: float = maxf(0.0, float(st.get("fogDensity", ASHFOX_ATMO_FALLBACK_FOG_DENSITY))) * _active_weather_mult()
		if _sky_mat != null:
			_ensure_cloud_lut()
			_sky_mat.set_shader_parameter("zenith_color", zenith)
			_sky_mat.set_shader_parameter("horizon_color", horizon)
			_sky_mat.set_shader_parameter("haze_color", haze)
			_sky_mat.set_shader_parameter("ground_color", haze * 0.55)
			_sky_mat.set_shader_parameter("sun_dir", sun_dir)
			_sky_mat.set_shader_parameter("sun_color", aerial_sun_col)
			_sky_mat.set_shader_parameter("cloud_cover", ASHFOX_ATMO_CLOUD_COVERAGE)
		_flora_sun_dir = sun_dir
		_push_flora_param("sun_dir", _flora_sun_dir)
		_has_aerial_params = true
		_aerial_sun_dir = sun_dir
		_aerial_sun_color = aerial_sun_col
		_aerial_sky_color = zenith
		_aerial_horizon_color = horizon
		_aerial_fog_color = haze
		_aerial_fog_density = fog_dens
		_push_aerial_params()
		if _world_env != null and _world_env.environment != null:
			var env := _world_env.environment
			env.fog_enabled = true
			env.fog_mode = Environment.FOG_MODE_EXPONENTIAL
			env.fog_light_color = haze
			env.fog_density = fog_dens
			env.fog_aerial_perspective = 0.85
			env.fog_sun_scatter = 0.35
			env.fog_sky_affect = 0.72

	func _apply_aerial_params_to_mat(sm: ShaderMaterial) -> void:
		if sm == null or not is_instance_valid(sm):
			return
		sm.set_shader_parameter("sun_dir", _aerial_sun_dir)
		sm.set_shader_parameter("sun_color", _aerial_sun_color)
		sm.set_shader_parameter("sky_color", _aerial_sky_color)
		sm.set_shader_parameter("horizon_color", _aerial_horizon_color)
		sm.set_shader_parameter("fog_color", _aerial_fog_color)
		sm.set_shader_parameter("fog_density", _aerial_fog_density)

	func _push_aerial_to_list(mats: Array[ShaderMaterial]) -> void:
		for i in range(mats.size() - 1, -1, -1):
			var sm := mats[i]
			if sm == null or not is_instance_valid(sm):
				mats.remove_at(i)
				continue
			_apply_aerial_params_to_mat(sm)

	func _apply_wetness_params_to_mat(sm: ShaderMaterial) -> void:
		if sm == null or not is_instance_valid(sm):
			return
		sm.set_shader_parameter("uAshfoxRainIntensity", _wet_rain_intensity)
		sm.set_shader_parameter("uAshfoxSurfaceWetness", _wet_surface)
		sm.set_shader_parameter("uAshfoxPuddleCoverage", _wet_puddle)
		sm.set_shader_parameter("uAshfoxRippleTime", _wet_ripple_time)
		sm.set_shader_parameter("uAshfoxReflectionTier", _wet_reflection_tier_index(_wet_reflection_tier))
		if _shore_tex != null:
			sm.set_shader_parameter("shore_map", _shore_tex)
		sm.set_shader_parameter("shore_bounds", _shore_bounds)
		sm.set_shader_parameter("shore_range", _shore_range)

	func _apply_crowd_wetness_params_to_mat(sm: ShaderMaterial) -> void:
		if sm == null or not is_instance_valid(sm):
			return
		_apply_wetness_params_to_mat(sm)
		sm.set_shader_parameter("has_sky_exposure", 1.0)

	func _push_wetness_to_list(mats: Array[ShaderMaterial]) -> void:
		for i in range(mats.size() - 1, -1, -1):
			var sm := mats[i]
			if sm == null or not is_instance_valid(sm):
				mats.remove_at(i)
				continue
			_apply_wetness_params_to_mat(sm)

	func _push_wetness_params() -> void:
		_push_wetness_to_list(_terrain_arr_mats)
		_push_wetness_to_list(_flora_mats)
		for crowd in _bound_crowds:
			if crowd != null and is_instance_valid(crowd.node):
				for mat in crowd.materials:
					_apply_crowd_wetness_params_to_mat(mat)
		if _water_material is ShaderMaterial:
			_apply_wetness_params_to_mat(_water_material as ShaderMaterial)
		_push_wetness_to_list(_water_shader_mats)

	func _push_aerial_params() -> void:
		_push_aerial_to_list(_terrain_arr_mats)
		_push_aerial_to_list(_flora_mats)
		if _water_material is ShaderMaterial:
			_apply_aerial_params_to_mat(_water_material as ShaderMaterial)
		_push_aerial_to_list(_water_shader_mats)
		_push_wetness_params()

	func _push_flora_param(param: String, val: Variant) -> void:
		for i in range(_flora_mats.size() - 1, -1, -1):
			var sm := _flora_mats[i]
			if sm == null or not is_instance_valid(sm):
				_flora_mats.remove_at(i)
				continue
			sm.set_shader_parameter(param, val)

	func _push_water_param(param: String, val: Variant) -> void:
		if _water_material is ShaderMaterial:
			(_water_material as ShaderMaterial).set_shader_parameter(param, val)
		for i in range(_water_shader_mats.size() - 1, -1, -1):
			var sm := _water_shader_mats[i]
			if sm == null or not is_instance_valid(sm):
				_water_shader_mats.remove_at(i)
				continue
			sm.set_shader_parameter(param, val)

	func _set_water_material_param(param: String, val: Variant) -> void:
		if _water_material is ShaderMaterial:
			(_water_material as ShaderMaterial).set_shader_parameter(param, val)

	func _push_sky_param(param: String, val: Variant) -> void:
		if _sky_mat != null:
			_sky_mat.set_shader_parameter(param, val)

	func _apply_water_time_binding(water_time: float, off_y: float) -> void:
		if _water_material is ShaderMaterial:
			(_water_material as ShaderMaterial).set_shader_parameter("water_time", water_time)
			return
		if _water_material is BaseMaterial3D:
			(_water_material as BaseMaterial3D).uv1_offset.y = off_y
			return
		for i in range(_water_shader_mats.size() - 1, -1, -1):
			var sm := _water_shader_mats[i]
			if sm == null or not is_instance_valid(sm):
				_water_shader_mats.remove_at(i)
				continue
			sm.set_shader_parameter("water_time", water_time)
		for i in range(_water_base_mats.size() - 1, -1, -1):
			var bm := _water_base_mats[i]
			if bm == null or not is_instance_valid(bm):
				_water_base_mats.remove_at(i)
				continue
			bm.uv1_offset.y = off_y

	static func _apply_subterranean_params_to_mat(sm: ShaderMaterial, info: Dictionary) -> void:
		sm.set_shader_parameter("sub_opening_count", info["oc"])
		sm.set_shader_parameter("sub_openings", info["openings"])
		sm.set_shader_parameter("sub_zone_count", info["zc"])
		sm.set_shader_parameter("sub_zones_xz", info["xz"])
		sm.set_shader_parameter("sub_zones_y", info["y"])

	func _apply_underwater_fog(uw: float) -> void:
		if _world_env == null or _world_env.environment == null:
			return
		var env := _world_env.environment
		if uw > 0.01:
			if not _uw_fog_saved:
				_saved_fog_enabled = env.fog_enabled
				_saved_fog_color = env.fog_light_color
				_saved_fog_density = env.fog_density
				_uw_fog_saved = true
			env.fog_enabled = true
			env.fog_light_color = _saved_fog_color.lerp(ASHFOX_UW_TINT_COLOR, uw)
			env.fog_density = lerpf(_saved_fog_density, 0.055, uw)
		elif _uw_fog_saved:
			env.fog_enabled = _saved_fog_enabled
			env.fog_light_color = _saved_fog_color
			env.fog_density = _saved_fog_density
			_uw_fog_saved = false

	func _ensure_refl_cam_cull_mask(main_cam: Camera3D) -> void:
		main_cam.cull_mask |= ASHFOX_REFL_DETAIL_MASK | AshfoxWorldBatch.ASHFOX_INTERIOR_PROP_MASK

	func _has_planar_refl_target() -> bool:
		return _refl_viewport != null

	func _set_planar_refl_enabled(enabled: bool) -> void:
		if _refl_viewport != null:
			_refl_viewport.render_target_update_mode = SubViewport.UPDATE_ONCE if enabled else SubViewport.UPDATE_DISABLED

	func _render_planar_reflection_pass(main_cam: Camera3D, r_pos: Vector3, r_tgt: Vector3, r_up: Vector3) -> bool:
		if _refl_viewport == null:
			configure_planar_reflection(main_cam, _water_plane_y, _refl_downsample)
		if _refl_viewport == null or _refl_cam == null:
			return false
		var vp := main_cam.get_viewport()
		if vp != null:
			var vrect := vp.get_visible_rect().size
			var scale_f := minf(1.0 / float(_refl_downsample), float(AshfoxWorldBatch.REFL_MAX_RES_PX) / maxf(1.0, maxf(vrect.x, vrect.y)))
			var sz := Vector2i(maxi(2, int(vrect.x * scale_f)), maxi(2, int(vrect.y * scale_f)))
			if _refl_viewport.size != sz:
				_refl_viewport.size = sz
		_refl_viewport.render_target_update_mode = SubViewport.UPDATE_ONCE
		_refl_viewport.mesh_lod_threshold = 4.0
		_refl_cam.fov = main_cam.fov
		_refl_cam.near = main_cam.near
		_refl_cam.far = minf(main_cam.far, ASHFOX_REFL_MAX_FAR_M)
		_refl_cam.cull_mask = main_cam.cull_mask & ~_water_cull_mask & ~ASHFOX_REFL_DETAIL_MASK & ~AshfoxWorldBatch.ASHFOX_INTERIOR_PROP_MASK
		_refl_cam.look_at_from_position(r_pos, r_tgt, r_up)
		var refl_vp: Projection = _refl_cam.get_camera_projection() * Projection(_refl_cam.global_transform.affine_inverse())
		_push_water_param("reflection_tex", _refl_viewport.get_texture())
		_push_water_param("refl_vp", refl_vp)
		_push_water_param("has_planar_refl", 1.0)
		return true

	func _bind_water_layers_cached() -> void:
		for i in range(_water_meshes.size() - 1, -1, -1):
			var mi := _water_meshes[i]
			if mi == null or not is_instance_valid(mi):
				_water_meshes.remove_at(i)
				continue
			(mi as VisualInstance3D).layers = _water_cull_mask

	func configure_planar_reflection(main_cam: Camera3D, water_y: float = 0.0, downsample: int = 2, water_cull_mask: int = 2) -> void:
		_water_plane_y = water_y
		_refl_downsample = clampi(downsample, 1, 4)
		_water_cull_mask = water_cull_mask if water_cull_mask != 0 else 2
		_bind_water_layers_cached()
		if _refl_viewport == null and root != null:
			_refl_viewport = SubViewport.new()
			_refl_viewport.render_target_update_mode = SubViewport.UPDATE_ONCE
			_refl_viewport.mesh_lod_threshold = 4.0
			_refl_viewport.positional_shadow_atlas_size = 0
			_refl_cam = Camera3D.new()
			_refl_cam.cull_mask = 0x7FFFFFFF & ~_water_cull_mask & ~ASHFOX_REFL_DETAIL_MASK & ~AshfoxWorldBatch.ASHFOX_INTERIOR_PROP_MASK
			_refl_viewport.add_child(_refl_cam)
			root.add_child(_refl_viewport)
		if _refl_cam != null and main_cam != null:
			main_cam.cull_mask |= ASHFOX_REFL_DETAIL_MASK | AshfoxWorldBatch.ASHFOX_INTERIOR_PROP_MASK
			_refl_cam.fov = main_cam.fov
			_refl_cam.near = main_cam.near
			_refl_cam.far = minf(main_cam.far, ASHFOX_REFL_MAX_FAR_M)
			_refl_cam.cull_mask = main_cam.cull_mask & ~_water_cull_mask & ~ASHFOX_REFL_DETAIL_MASK & ~AshfoxWorldBatch.ASHFOX_INTERIOR_PROP_MASK

	static func build_terrain_texture_array(atlas_tex: Texture2D, cols: int, rows: int, tile_px: int, layer_count: int) -> Texture2DArray:
		if atlas_tex == null or cols <= 0 or tile_px <= 0 or layer_count <= 0:
			return null
		var src := atlas_tex.get_image()
		if src == null:
			return null
		src.decompress()
		var slices: Array[Image] = []
		for l in range(layer_count):
			var x0 := (l % cols) * tile_px
			var y0 := int(l / cols) * tile_px
			var tile := Image.create(tile_px, tile_px, true, src.get_format())
			if x0 + tile_px <= src.get_width() and y0 + tile_px <= src.get_height():
				tile.blit_rect(src, Rect2i(x0, y0, tile_px, tile_px), Vector2i.ZERO)
			tile.generate_mipmaps()
			slices.append(tile)
		var arr := Texture2DArray.new()
		arr.create_from_images(slices)
		return arr

	static func _apply_terrain_arr_to_mat(sm: ShaderMaterial, base_arr: Texture2DArray, ormh_arr: Texture2DArray, norm_arr: Texture2DArray, orient_mask: Array, pom_scale: float, fade_end: float) -> void:
		if sm == null:
			return
		sm.set_shader_parameter("base_arr", base_arr)
		if ormh_arr != null:
			sm.set_shader_parameter("ormh_arr", ormh_arr)
		if norm_arr != null:
			sm.set_shader_parameter("norm_arr", norm_arr)
		if not orient_mask.is_empty():
			sm.set_shader_parameter("orient_mask_bits", _pack_orient_mask_bits(orient_mask))
		sm.set_shader_parameter("pom_scale", pom_scale)
		sm.set_shader_parameter("pom_fade_end", fade_end)

	static func bind_terrain_array(scope: Node, base_arr: Texture2DArray, ormh_arr: Texture2DArray, norm_arr: Texture2DArray, orient_mask: Array = [], pom_scale: float = ASHFOX_POM_SCALE, fade_end: float = ASHFOX_POM_FADE_END_M) -> void:
		if scope == null or base_arr == null:
			return
		var stack: Array = [scope]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MeshInstance3D and not _is_water_mesh(cur):
				var mat := (cur as MeshInstance3D).get_active_material(0)
				if mat is ShaderMaterial:
					_apply_terrain_arr_to_mat(mat as ShaderMaterial, base_arr, ormh_arr, norm_arr, orient_mask, pom_scale, fade_end)
			for child in cur.get_children():
				stack.append(child)

	static func bind_terrain_pom(scope: Node, height_tex: Texture2D, pom_scale: float = ASHFOX_POM_SCALE, fade_end: float = ASHFOX_POM_FADE_END_M) -> void:
		if scope == null or height_tex == null:
			return
		var stack: Array = [scope]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MeshInstance3D and not _is_water_mesh(cur):
				var mat := (cur as MeshInstance3D).get_active_material(0)
				if mat is BaseMaterial3D:
					var bm := mat as BaseMaterial3D
					bm.heightmap_enabled = true
					bm.heightmap_deep_parallax = true
					bm.heightmap_texture = height_tex
					bm.heightmap_scale = pom_scale
				elif mat is ShaderMaterial:
					var sm := mat as ShaderMaterial
					sm.set_shader_parameter("height_tex", height_tex)
					sm.set_shader_parameter("pom_scale", pom_scale)
					sm.set_shader_parameter("pom_fade_end", fade_end)
			for child in cur.get_children():
				stack.append(child)

	func _dispose_planar_water() -> void:
		if _uw_fog_saved and _world_env != null and _world_env.environment != null:
			_world_env.environment.fog_enabled = _saved_fog_enabled
			_world_env.environment.fog_light_color = _saved_fog_color
			_world_env.environment.fog_density = _saved_fog_density
			_uw_fog_saved = false
		if _refl_viewport != null and is_instance_valid(_refl_viewport):
			_refl_viewport.queue_free()
		_refl_viewport = null
		_refl_cam = null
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
