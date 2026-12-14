	func _configure_sky(sky_shader: Shader) -> void:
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

	# Godot has no three-split mode. Round high up to four to preserve shadow coverage.
	const SHADOW_MODES := {
		1: DirectionalLight3D.SHADOW_ORTHOGONAL,
		2: DirectionalLight3D.SHADOW_PARALLEL_2_SPLITS,
		3: DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS,
		4: DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS,
	}

	func _bind_lighting(sun: Dictionary, fill: Dictionary) -> void:
		if _sun_light != null:
			_sun_light.shadow_enabled = true
			_sun_light.directional_shadow_mode = SHADOW_MODES[_tier.csmCascades]
			_sun_light.directional_shadow_max_distance = _tier.csmMaxFar
			_sun_light.directional_shadow_blend_splits = true
			_sun_light.shadow_blur = 2.0 if _tier.shadowFilter == "pcss" else 1.0
			_sun_light.light_color = sun.color
			_sun_light.light_energy = sun.energy
			var up := Vector3.FORWARD if absf(sun.direction.y) > 0.999 else Vector3.UP
			_sun_light.look_at_from_position(sun.direction * WORLD_ATMO_TUNING.skyRadius, Vector3.ZERO, up)
		if _world_env != null:
			var env := _world_env.environment
			env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
			env.ambient_light_color = fill.sky.lerp(fill.ground, 0.5)
			env.ambient_light_energy = fill.energy * (1 + WORLD_ATMO_TUNING.twilightEnvBoost * sun.twilight)
			env.fog_mode = Environment.FOG_MODE_EXPONENTIAL
			_bind_fog(env, _underwater_mix)
			env.fog_height = manifest.get("seaLevel", 0.0)
			env.fog_height_density = _look.fogHeightFalloff
			env.fog_aerial_perspective = clampf(_aerial_fog_density * WORLD_ATMO_TUNING.aerialFarMeters, 0, 1)
			env.fog_sun_scatter = _look.mieHalo
			_bind_post(env)

	func _bind_fog(env: Environment, weight: float) -> void:
		env.fog_enabled = _aerial_fog_density > 0 or weight > 0
		env.fog_light_color = _aerial_fog_color.lerp(ASHFOX_UW_TINT_COLOR, weight)
		env.fog_density = lerpf(_aerial_fog_density, 0.055, weight)

	func _bind_post(env: Environment) -> void:
		_bind_ssr(env)
		env.tonemap_mode = Environment.TONE_MAPPER_LINEAR
		env.tonemap_exposure = 1.0
		env.adjustment_enabled = false
		env.glow_enabled = false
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

	func _bind_lit_surface(mi: MeshInstance3D, surface: int, role: String, mat: Material, owned: Dictionary) -> void:
		var atlas: Dictionary = mi.mesh.surface_tables.get(surface, {}) if mi.mesh is AshfoxWorldBatch.SurfaceMesh else {}
		if role == "terrain":
			if _terrain_material == null:
				_terrain_material = ShaderMaterial.new()
				_terrain_material.shader = Shader.new()
				_terrain_material.shader.code = ASHFOX_TERRAIN_ARRAY_SHADER
				_track_point_receiver(_terrain_material)
				_track_terrain_arr_mat(_terrain_material)
			if not atlas.is_empty() and _terrain_atlas.is_empty():
				_bind_surface_layers(_terrain_material, atlas)
				_terrain_atlas = atlas
			# The exported UV2 ramp is shared. A horizon or LOD without AO may load first.
			if mat is BaseMaterial3D and mat.ao_texture != null and _terrain_material.get_shader_parameter("ao_lut") == null:
				_terrain_material.set_shader_parameter("ao_lut", mat.ao_texture)
			mi.set_surface_override_material(surface, _terrain_material)
		elif mat is BaseMaterial3D and mi.mesh is ArrayMesh and mi.mesh.surface_get_format(surface) & Mesh.ARRAY_FORMAT_CUSTOM3:
			mi.set_surface_override_material(surface, _baked_surface_material(mat, atlas, owned))
