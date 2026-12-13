	func configure_world_atmosphere(sun_light: DirectionalLight3D = null, world_env: WorldEnvironment = null, sky_shader: Shader = null) -> void:
		if _look.is_empty():
			push_error("Supply a world atmosphere or apply_glb_look first")
			return
		_sun_light = sun_light
		if _world_env != world_env:
			_detach_ssr()
			_detach_camera()
		_world_env = world_env
		if sky_shader != null:
			_sky_mat = ShaderMaterial.new()
			_sky_mat.shader = sky_shader
			_ensure_cloud_lut()
		if _world_env != null:
			if _world_env.environment == null:
				_world_env.environment = Environment.new()
			if _sky_mat != null:
				var sky := Sky.new()
				sky.sky_material = _sky_mat
				_world_env.environment.sky = sky
				_world_env.environment.background_mode = Environment.BG_SKY
			if _world_env.is_inside_tree():
				var viewport := _world_env.get_viewport()
				viewport.msaa_3d = {0: Viewport.MSAA_DISABLED, 2: Viewport.MSAA_2X, 4: Viewport.MSAA_4X}[_tier.msaaSamples]
				viewport.scaling_3d_scale = _tier.renderScale
		_apply_atmosphere_stage()

	func _bind_lighting(sun: Dictionary, fill: Dictionary) -> void:
		if _sun_light != null:
			_sun_light.shadow_enabled = true
			_sun_light.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS if _tier.csmCascades > 2 else DirectionalLight3D.SHADOW_PARALLEL_2_SPLITS
			_sun_light.directional_shadow_max_distance = _tier.csmMaxFar
			_sun_light.directional_shadow_blend_splits = true
			_sun_light.shadow_blur = 2.0 if _tier.shadowFilter == "pcss" else 1.0
			_sun_light.light_color = sun.color
			_sun_light.light_energy = sun.energy
			var up := Vector3.FORWARD if absf(sun.direction.y) > 0.999 else Vector3.UP
			_sun_light.look_at_from_position(sun.direction * WORLD_ATMO_TUNING.skyRadius, Vector3.ZERO, up)
		_push_sky_param("zenith_color", _aerial_sky_color)
		_push_sky_param("horizon_color", _aerial_horizon_color)
		_push_sky_param("haze_color", _aerial_fog_color)
		_push_sky_param("ground_color", fill.ground)
		_push_sky_param("sun_dir", _aerial_sun_dir)
		_push_sky_param("sun_color", _aerial_sun_color)
		_push_sky_param("cloud_cover", _look.clouds.coverage)
		_push_sky_param("cloud_altitude", _look.clouds.altitude)
		_push_sky_param("cloud_layers", _tier.cloudLayers)
		_push_sky_param("mie_halo", _look.mieHalo)
		_push_sky_param("alpenglow", _look.alpenglow)
		if _world_env != null:
			var env := _world_env.environment
			env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
			env.ambient_light_color = fill.sky.lerp(fill.ground, 0.5)
			env.ambient_light_energy = fill.energy * (1 + WORLD_ATMO_TUNING.twilightEnvBoost * sun.twilight)
			env.fog_enabled = _aerial_fog_density > 0
			env.fog_mode = Environment.FOG_MODE_EXPONENTIAL
			env.fog_light_color = _aerial_fog_color
			env.fog_density = _aerial_fog_density
			env.fog_height = manifest.get("seaLevel", 0.0)
			env.fog_height_density = _look.fogHeightFalloff
			env.fog_aerial_perspective = clampf(_aerial_fog_density * WORLD_ATMO_TUNING.aerialFarMeters, 0, 1)
			env.fog_sun_scatter = _look.mieHalo
			_bind_post(env)

	var _grade_texture: ImageTexture3D

	func _grade_correction() -> ImageTexture3D:
		var cool := _grade_tint(_look.grade.coolRgb)
		var warm := _grade_tint(_look.grade.warmRgb)
		if _grade_texture != null and cool == _grade_cool and warm == _grade_warm:
			return _grade_texture
		_grade_cool = cool
		_grade_warm = warm
		var slices: Array[Image] = []
		for blue in range(GRADE_SIZE):
			slices.append(_grade_slice(blue))
		_grade_texture = ImageTexture3D.new()
		_grade_texture.create(Image.FORMAT_RGBAH, GRADE_SIZE, GRADE_SIZE, GRADE_SIZE, false, slices)
		return _grade_texture

	func _bind_post(env: Environment) -> void:
		_bind_ssr(env)
		env.tonemap_mode = Environment.TONE_MAPPER_ACES
		if _camera_intent.is_empty():
			env.tonemap_exposure = pow(2.0, _look.exposureEv)
		else:
			_bind_camera_post(env)
		env.glow_enabled = _tier.bloomMips > 0 and _look.bloom.intensity > 0
		env.glow_intensity = _look.bloom.intensity
		env.glow_hdr_threshold = _look.bloom.threshold
		env.glow_normalized = true
		for level in range(7):
			env.set_glow_level(level, 1.0 if level < _tier.bloomMips else 0.0)
		env.adjustment_enabled = true
		env.adjustment_color_correction = _grade_correction()
		env.adjustment_contrast = _look.grade.contrast
		env.adjustment_saturation = _look.grade.saturation
		var ao := float(_tier.gtaoScale)
		env.ssao_enabled = ao > 0
		env.ssil_enabled = ao > 0
		if ao > 0:
			var bounce := _linear_rgb(_look.skyBounceRgb).get_luminance()
			env.ssao_radius = 1.0 + bounce * ao
			env.ssao_intensity = _look.grade.contrast * (1.0 + ao)
			env.ssao_detail = ao
			env.ssil_radius = env.ssao_radius
			env.ssil_intensity = bounce * (1.0 + ao)

	var _terrain_material: ShaderMaterial
	var _baked_materials := {}

	func _bind_lit_surface(mi: MeshInstance3D, surface: int, role: String, mat: Material) -> void:
		if role == "terrain":
			if _terrain_material == null:
				_terrain_material = ShaderMaterial.new()
				_terrain_material.shader = Shader.new()
				_terrain_material.shader.code = ASHFOX_TERRAIN_ARRAY_SHADER
				_track_point_receiver(_terrain_material)
				_track_terrain_arr_mat(_terrain_material)
			# The exported UV2 ramp is shared. A horizon or LOD without AO may load first.
			if mat is BaseMaterial3D and mat.ao_texture != null and _terrain_material.get_shader_parameter("ao_lut") == null:
				_terrain_material.set_shader_parameter("ao_lut", mat.ao_texture)
			mi.set_surface_override_material(surface, _terrain_material)
		elif mat is BaseMaterial3D and mi.mesh is ArrayMesh and mi.mesh.surface_get_format(surface) & Mesh.ARRAY_FORMAT_CUSTOM3:
			if not _baked_materials.has(mat):
				var sm := _build_actor_shader_mat(mat)
				_track_point_receiver(sm)
				_baked_materials[mat] = sm
				_track_flora_mat(sm)
			mi.set_surface_override_material(surface, _baked_materials[mat])
