# Layer 3 Godot 4 adapter bridge: ShaderMaterial, SubViewport, DirectionalLight3D, WorldEnvironment, Texture2DArray, MultiMeshInstance3D, AudioStreamPlayer3D, and Skeleton3D/AnimationPlayer pose hooks.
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

	class ScissorMaterial extends ShaderMaterial:
		# Keep the paired depth variant when actor isolation duplicates the material.
		@export_storage var depth: ShaderMaterial

	static func _is_scissor(bm: BaseMaterial3D) -> bool:
		return bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR

	static func _actor_sampler(code: String, bm: BaseMaterial3D) -> String:
		var filters := ["filter_nearest", "filter_linear", "filter_nearest_mipmap", "filter_linear_mipmap", "filter_nearest_mipmap_anisotropic", "filter_linear_mipmap_anisotropic"]
		code = code.replace("filter_nearest_mipmap", filters[bm.texture_filter])
		if not bm.texture_repeat:
			code = code.replace("repeat_enable", "repeat_disable")
		return code

	static func _bind_actor_coverage(sm: ShaderMaterial, bm: BaseMaterial3D) -> void:
		sm.set_shader_parameter("has_albedo", bm.albedo_texture != null)
		sm.set_shader_parameter("albedo_tex", bm.albedo_texture)
		sm.set_shader_parameter("albedo_col", bm.albedo_color)
		sm.set_shader_parameter("actor_vertex_color", bm.vertex_color_use_as_albedo)
		sm.set_shader_parameter("actor_uv_scale", Vector2(bm.uv1_scale.x, bm.uv1_scale.y))
		sm.set_shader_parameter("actor_uv_offset", Vector2(bm.uv1_offset.x, bm.uv1_offset.y))
		sm.set_shader_parameter("actor_alpha_cutoff", bm.alpha_scissor_threshold)

	static func _build_scissor_depth(bm: BaseMaterial3D) -> ShaderMaterial:
		var depth := ShaderMaterial.new()
		depth.shader = Shader.new()
		depth.shader.code = _actor_sampler("#define ACTOR_SCISSOR\n" + POINT_DEPTH, bm)
		_bind_actor_coverage(depth, bm)
		return depth

	# Imported glTF PBR materials use one isolated actor variant per mesh/surface.
	func _build_actor_shader_mat(bm: BaseMaterial3D) -> ShaderMaterial:
		var code: String = ASHFOX_WORLD_SCATTER_SHADER.replace(", fog_disabled", "").replace("uniform vec4 albedo_col =", "uniform vec4 albedo_col : source_color =")
		code = _actor_sampler(code, bm)
		if bm.no_depth_test:
			code = code.replace("render_mode ", "render_mode depth_test_disabled, ")
		if bm.cull_mode == BaseMaterial3D.CULL_DISABLED:
			code = code.replace("cull_back", "cull_disabled")
		elif bm.cull_mode == BaseMaterial3D.CULL_FRONT:
			code = code.replace("cull_back", "cull_front")
		var modes := ["blend_mix", "blend_add", "blend_sub", "blend_mul", "blend_premul_alpha"]
		code = code.replace("render_mode ", "render_mode " + modes[bm.blend_mode] + ", ")
		var sm: ShaderMaterial = ScissorMaterial.new() if _is_scissor(bm) else ShaderMaterial.new()
		if sm is ScissorMaterial:
			sm.depth = _build_scissor_depth(bm)
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a; ALPHA_SCISSOR_THRESHOLD = actor_alpha_cutoff;")
		elif bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_HASH:
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a; ALPHA_HASH_SCALE = actor_alpha_hash_scale;")
		elif bm.transparency != BaseMaterial3D.TRANSPARENCY_DISABLED:
			code = code.replace("ROUGHNESS = rough;", "ROUGHNESS = rough; ALPHA = c.a;")
			if bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_DEPTH_PRE_PASS:
				code = code.replace("render_mode ", "render_mode depth_prepass_alpha, ")
		if bm.depth_draw_mode == BaseMaterial3D.DEPTH_DRAW_ALWAYS:
			code = code.replace("render_mode ", "render_mode depth_draw_always, ")
		elif bm.depth_draw_mode == BaseMaterial3D.DEPTH_DRAW_DISABLED:
			code = code.replace("render_mode ", "render_mode depth_draw_never, ")
		if bm.shading_mode == BaseMaterial3D.SHADING_MODE_UNSHADED:
			code = code.replace("render_mode ", "render_mode unshaded, ")
		var sh := Shader.new()
		sh.code = code
		sm.shader = sh
		sm.resource_name = bm.resource_name
		sm.render_priority = bm.render_priority
		_bind_actor_coverage(sm, bm)
		_bind_actor_pbr(sm, bm)
		return sm

	static func _bind_actor_pbr(sm: ShaderMaterial, bm: BaseMaterial3D) -> void:
		sm.set_shader_parameter("actor_material", true)
		sm.set_shader_parameter("has_normal", bm.normal_enabled and bm.normal_texture != null)
		sm.set_shader_parameter("normal_tex", bm.normal_texture)
		# ORMMaterial3D reads G/B directly. Unit factors preserve those samples.
		var is_orm := bm is ORMMaterial3D
		sm.set_shader_parameter("actor_roughness", 1.0 if is_orm else bm.roughness)
		sm.set_shader_parameter("actor_metallic", 1.0 if is_orm else bm.metallic)
		sm.set_shader_parameter("actor_specular", bm.metallic_specular)
		sm.set_shader_parameter("actor_normal_scale", bm.normal_scale)
		sm.set_shader_parameter("actor_alpha_hash_scale", bm.alpha_hash_scale)
		sm.set_shader_parameter("actor_metallic_tex", bm.metallic_texture)
		sm.set_shader_parameter("actor_has_metallic_tex", bm.metallic_texture != null)
		sm.set_shader_parameter("actor_metallic_channel", bm.metallic_texture_channel)
		sm.set_shader_parameter("actor_roughness_tex", bm.roughness_texture)
		sm.set_shader_parameter("actor_has_roughness_tex", bm.roughness_texture != null)
		sm.set_shader_parameter("actor_roughness_channel", bm.roughness_texture_channel)
		sm.set_shader_parameter("actor_emission_tex", bm.emission_texture)
		sm.set_shader_parameter("actor_has_emission_tex", bm.emission_texture != null)
		sm.set_shader_parameter("actor_emission", bm.emission if bm.emission_enabled else Color.BLACK)
		sm.set_shader_parameter("actor_emission_energy", bm.emission_energy_multiplier if bm.emission_enabled else 0.0)
		sm.set_shader_parameter("actor_emission_operator", bm.emission_operator)
		sm.set_shader_parameter("actor_ao_tex", bm.ao_texture)
		sm.set_shader_parameter("actor_has_ao", bm.ao_enabled and bm.ao_texture != null)
		sm.set_shader_parameter("actor_ao_channel", bm.ao_texture_channel)
		sm.set_shader_parameter("actor_ao_light_affect", bm.ao_light_affect)
		if is_orm and bm.orm_texture != null:
			sm.set_shader_parameter("actor_metallic_tex", bm.orm_texture)
			sm.set_shader_parameter("actor_has_metallic_tex", true)
			sm.set_shader_parameter("actor_metallic_channel", BaseMaterial3D.TEXTURE_CHANNEL_BLUE)
			sm.set_shader_parameter("actor_roughness_tex", bm.orm_texture)
			sm.set_shader_parameter("actor_has_roughness_tex", true)
			sm.set_shader_parameter("actor_roughness_channel", BaseMaterial3D.TEXTURE_CHANNEL_GREEN)
			sm.set_shader_parameter("actor_ao_tex", bm.orm_texture)
			sm.set_shader_parameter("actor_has_ao", true)
			sm.set_shader_parameter("actor_ao_channel", BaseMaterial3D.TEXTURE_CHANNEL_RED)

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
				_release_actor_variant(owned[surface])
				owned.erase(surface)
		for surface in range(count):
			var mat := mi.get_active_material(surface)
			var entry: Dictionary = owned.get(surface, {})
			if not entry.has("material") or entry["material"] != mat:
				_release_caster(mi.get_instance_id())
				_release_actor_variant(entry)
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
		mi.set_meta("ashfox_actor_wet_variants", owned)

	func _build_flora_shader_mat(mat: Material, is_ground: bool = true, is_leaf_block: bool = false, sun_dir: Vector3 = Vector3.ZERO) -> ShaderMaterial:
		if not (mat is BaseMaterial3D):
			return null
		var bm := mat as BaseMaterial3D
		var sh := Shader.new()
		var code := ASHFOX_WORLD_FLORA_SHADER
		if _tier.msaaSamples >= 2 and _tier.alphaToCoverage:
			# ShaderMaterial equivalent of BaseMaterial3D.alpha_antialiasing_mode.
			code = code.replace("render_mode ", "render_mode alpha_to_coverage, ")
			code = code.replace("// coverage", "ALPHA_ANTIALIASING_EDGE = alpha_cut * 0.5; ALPHA_TEXTURE_COORDINATE = UV * vec2(textureSize(albedo_tex, 0));")
		sh.code = code.replace("cull_disabled", "cull_back") if is_leaf_block else code
		var sm := ShaderMaterial.new()
		sm.shader = sh
		sm.resource_name = bm.resource_name
		sm.set_shader_parameter("albedo_tex", bm.albedo_texture)
		sm.set_shader_parameter("albedo_col", bm.albedo_color)
		sm.set_shader_parameter("alpha_cut", 0.5)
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

	func _apply_aerial_params_to_mat(sm: ShaderMaterial) -> void:
		if sm == null or not is_instance_valid(sm):
			return
		sm.set_shader_parameter("uCloudCoverage", _look.clouds.coverage)
		sm.set_shader_parameter("uSkyIrradiance", Vector3(_look.skyBounceRgb[0], _look.skyBounceRgb[1], _look.skyBounceRgb[2]))
		sm.set_shader_parameter("uDaylight", clampf((rad_to_deg(asin(_aerial_sun_dir.y)) + 6.0) / 24.0, 0, 1))
		sm.set_shader_parameter("sun_dir", _aerial_sun_dir)
		sm.set_shader_parameter("sun_color", _aerial_sun_color)
		sm.set_shader_parameter("sky_color", _aerial_sky_color)
		sm.set_shader_parameter("horizon_color", _aerial_horizon_color)
		sm.set_shader_parameter("fog_color", _aerial_fog_color)
		sm.set_shader_parameter("fog_density", _aerial_fog_density)
		sm.set_shader_parameter("block_light_rgb", _rgb8(_look.blockLightRgb))
		sm.set_shader_parameter("block_light_gain", _block_gain)
		sm.set_shader_parameter("stage_light_scale", _stage_scale)
		sm.set_shader_parameter("fog_height_falloff", _look.fogHeightFalloff)
		sm.set_shader_parameter("fog_ref_y", manifest.get("seaLevel", 0.0))
		var mist: Dictionary = _look.get("valleyMist", {})
		sm.set_shader_parameter("valley_mist", Vector2(mist.get("altitude", 0), mist.get("density", 0) * 0.004))

	func _apply_wetness_params_to_mat(sm: ShaderMaterial) -> void:
		if sm == null or not is_instance_valid(sm):
			return
		sm.set_shader_parameter("uAshfoxRainIntensity", _wet_rain_intensity)
		sm.set_shader_parameter("uAshfoxSurfaceWetness", _wet_surface)
		sm.set_shader_parameter("uAshfoxPuddleCoverage", _wet_puddle)
		sm.set_shader_parameter("uAshfoxRippleTime", _wet_ripple_time)
		if _shore_tex != null:
			sm.set_shader_parameter("shore_map", _shore_tex)
		sm.set_shader_parameter("shore_bounds", _shore_bounds)
		sm.set_shader_parameter("shore_range", _shore_range)

	func _apply_crowd_wetness_params_to_mat(sm: ShaderMaterial) -> void:
		if sm == null or not is_instance_valid(sm):
			return
		_apply_wetness_params_to_mat(sm)
		sm.set_shader_parameter("has_sky_exposure", 1.0)

	func _push_flora_param(param: String, val: Variant) -> void:
		for i in range(_flora_mats.size() - 1, -1, -1):
			var sm := _flora_mats[i]
			if sm == null or not is_instance_valid(sm):
				_flora_mats.remove_at(i)
				continue
			sm.set_shader_parameter(param, val)

	static func _set_water_uniforms(sm: ShaderMaterial, params: Dictionary) -> void:
		for key in params:
			sm.set_shader_parameter(key, params[key])

	func _push_water_param(param: String, val: Variant) -> void:
		if _water_material is ShaderMaterial:
			(_water_material as ShaderMaterial).set_shader_parameter(param, val)
		for i in range(_water_shader_mats.size() - 1, -1, -1):
			var sm := _water_shader_mats[i]
			if sm == null or not is_instance_valid(sm):
				_water_shader_mats.remove_at(i)
				continue
			sm.set_shader_parameter(param, val)

	func _push_sky_param(param: String, val: Variant) -> void:
		if _sky_mat != null:
			_sky_mat.set_shader_parameter(param, val)

	static func _bind_water_clock(sm: ShaderMaterial, water_time: float) -> void:
		sm.set_shader_parameter("water_time", water_time)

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

# @ashfox:terrain

	func _restore_water_fog() -> void:
		if _uw_fog_saved and _world_env != null and _world_env.environment != null:
			_world_env.environment.fog_enabled = _saved_fog_enabled
			_world_env.environment.fog_light_color = _saved_fog_color
			_world_env.environment.fog_density = _saved_fog_density
			_uw_fog_saved = false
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
