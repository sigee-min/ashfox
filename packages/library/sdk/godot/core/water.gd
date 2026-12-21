	var _water_by_body: Dictionary = {}
	var _water_binding_errors: Array[String] = []
	var _water_shader: Shader

	# Single water body lookup policy shared by GLB import and material binding paths.
	# Outcomes: "body" (valid index), "none" (no contract and no manifest bodies), "error".
	static func _resolve_water_body(raw_index: Variant, has_contract: bool, bodies: Array, context: String = "", check_table: bool = true) -> Dictionary:
		if has_contract:
			if not AshfoxWorldWire._whole(raw_index, 0.0):
				return {"status": "error", "index": -1, "error": "%s: invalid water bodyIndex %s" % [context, str(raw_index)]}
			var index := int(raw_index)
			if check_table and (bodies.is_empty() or index >= bodies.size()):
				return {"status": "error", "index": -1, "error": "%s: water bodyIndex %d out of range (%d)" % [context, index, bodies.size()]}
			return {"status": "body", "index": index, "error": ""}
		if bodies.is_empty():
			return {"status": "none", "index": -1, "error": ""}
		if bodies.size() == 1:
			return {"status": "body", "index": 0, "error": ""}
		return {"status": "error", "index": -1, "error": "%s: missing water bodyIndex is ambiguous for %d bodies" % [context, bodies.size()]}

	func _record_water_error(msg: String) -> void:
		if not msg.is_empty() and not _water_binding_errors.has(msg):
			_water_binding_errors.append(msg)

	func _water_uniforms(resolved: ResolvedWater) -> Dictionary:
		return {
			"uWaterAbsorbCoeff": resolved.extinctionPerMeter,
			"uWaterShoreAbsorbCoeff": resolved.shoreExtinctionPerMeter,
			"uWaterShallowCol": resolved.scatterAlbedo,
			"fresnel_f0": resolved.fresnelF0,
			"fresnel_max": resolved.fresnelMax,
			"min_alpha": resolved.minSurfaceAlpha,
			"ggx_roughness": resolved.ggxRoughness,
			"toksvig_m": resolved.toksvigDistMeters,
			"toksvig_gain": resolved.toksvigRoughnessGain,
			"refraction": resolved.refractionStrength,
			"caustics_strength": resolved.causticStrength,
			"uFoamStyle": float(AshfoxWorldWire.WATER.foamStyle[2].find(resolved.foamStyle)),
			"foam_strength": resolved.foamStrength,
			"uFoamBandWidthM": resolved.foamBandWidthM,
			"uFoamPersistenceS": resolved.foamPersistenceS,
			"wave_height": resolved.waveScale,
			"uChoppiness": resolved.choppiness,
			"flow_speed": resolved.flowSpeedScale,
			"clarity": resolved.clarity,
			"god_ray_strength": resolved.godRayStrength,
			"underwater_clarity": resolved.underwaterClarity,
		}

	func _water_standard_material(body_index: int, depth_m: float = NAN) -> Material:
		var bodies: Array = manifest.get("water", [])
		var depth_key: Variant = depth_m if is_finite(depth_m) and depth_m >= 0.0 else null
		# Native StandardMaterial3D clones never consume normal_texture; key only by effective inputs.
		var key: Array = ["std", body_index, depth_key]
		if _water_by_body.has(key):
			return _water_by_body[key]
		var bm := (_water_material as StandardMaterial3D).duplicate(false) as StandardMaterial3D
		var resolved := ResolvedWater.new(bodies[body_index])
		# Godot 4 BaseMaterial3D dielectric reflectance: F0 = 0.16 * metallic_specular^2.
		bm.roughness = clampf(resolved.ggxRoughness, 0.0, 1.0)
		bm.metallic = 0.0
		bm.metallic_specular = clampf(sqrt(maxf(0.0, resolved.fresnelF0) / 0.16), 0.0, 1.0)
		var refr := maxf(0.0, resolved.refractionStrength)
		# Screen-space refraction requires Forward+ or Mobile (unsupported on Compatibility).
		bm.refraction_enabled = refr > 0.0
		bm.refraction_scale = refr
		bm.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		var unsupported: Array[String] = ["fresnelMax"]
		var transmittance := Vector3.ONE
		if depth_key != null:
			var d := float(depth_key)
			transmittance = Vector3(
				exp(-maxf(0.0, resolved.extinctionPerMeter.x) * d),
				exp(-maxf(0.0, resolved.extinctionPerMeter.y) * d),
				exp(-maxf(0.0, resolved.extinctionPerMeter.z) * d),
			)
			var base_col := bm.albedo_color
			bm.albedo_color = Color(base_col.r * transmittance.x, base_col.g * transmittance.y, base_col.b * transmittance.z, base_col.a)
		else:
			# No invented depth: report absorption unsupported until real scene depth (m) is supplied.
			unsupported.append("extinctionPerMeter_requires_scene_depth_m")
		bm.set_meta("ashfox_water_binding", {
			"bodyIndex": body_index, "id": resolved.id,
			"ggxRoughness": bm.roughness, "fresnelF0": resolved.fresnelF0, "fresnelMax": resolved.fresnelMax,
			"metallicSpecular": bm.metallic_specular, "refractionStrength": refr,
			"extinctionPerMeter": resolved.extinctionPerMeter, "depthM": depth_key,
			"transmittance": transmittance,
			"units": {"extinctionPerMeter": "m^-1", "depthM": "m", "roughness": "dimensionless", "refractionScale": "screen_uv"},
			"rendererRequirement": "Forward+ or Mobile for screen-space refraction; Compatibility lacks refraction pass",
			"unsupported": unsupported,
		})
		_water_by_body[key] = bm
		return bm

	func _body_material(index: Variant, base: Material, depth_m: float = NAN, has_contract: bool = true, context: String = "water material") -> Material:
		var bodies: Array = manifest.get("water", [])
		var resolved_ref := _resolve_water_body(index, has_contract, bodies, context)
		if _water_material is StandardMaterial3D:
			return _water_standard_material(int(resolved_ref["index"]), depth_m) if resolved_ref["status"] == "body" else _water_material
		if resolved_ref["status"] == "error":
			return null
		if _water_material is BaseMaterial3D:
			return _water_material
		if resolved_ref["status"] == "none" and not (_water_material is ShaderMaterial):
			return _water_material if _water_material != null else base
		var body_index: int = int(resolved_ref["index"])
		# Horizon and chunk surfaces can share a body but use different ripple maps.
		var ripple: Texture2D = base.normal_texture if base is BaseMaterial3D else null
		var key: Array = ["sh", body_index, ripple]
		if _water_by_body.has(key):
			return _water_by_body[key]
		var sm: ShaderMaterial
		if _water_material is ShaderMaterial:
			sm = _water_material.duplicate() as ShaderMaterial
		else:
			if _water_shader == null:
				_water_shader = Shader.new()
				_water_shader.code = WATER_SHADER
			sm = ShaderMaterial.new()
			sm.shader = _water_shader
		var params: Dictionary = {} if body_index < 0 else _water_uniforms(ResolvedWater.new(bodies[body_index]))
		params.uWaterCausticOctaves = float(_tier.waterCausticOctaves)
		if ripple != null:
			params.ripple_map = ripple
			params.uHasRippleMap = 1.0
		_set_water_uniforms(sm, params)
		_water_by_body[key] = sm
		return sm

	func _bind_water_surfaces(mi: MeshInstance3D) -> void:
		if mi.has_meta("ashfox_water_error"):
			_record_water_error(str(mi.get_meta("ashfox_water_error")))
			return
		var mesh: AshfoxWorldBatch.SurfaceMesh = mi.mesh as AshfoxWorldBatch.SurfaceMesh
		var bodies: Array = manifest.get("water", [])
		for surface in range(_surface_count(mi)):
			var has_contract: bool = mesh != null and mesh.water_bodies.has(surface)
			var raw_index: Variant = mesh.water_bodies[surface] if has_contract else null
			var ctx := "water surface %d on %s" % [surface, str(mi.name)]
			var resolved_ref := _resolve_water_body(raw_index, has_contract, bodies, ctx)
			if resolved_ref["status"] == "error":
				_record_water_error(str(resolved_ref["error"]))
				continue
			if resolved_ref["status"] == "none" and _water_material == null:
				_track_water_mat(mi.get_active_material(surface))
				continue
			var mat: Material = _body_material(raw_index, mi.mesh.surface_get_material(surface), NAN, has_contract, ctx)
			if mat == null:
				continue
			mi.set_surface_override_material(surface, mat)
			_track_water_mat(mi.get_active_material(surface))

	func set_water_material(mat: Material) -> void:
		if _disposed:
			return
		_water_material = mat
		_water_by_body.clear()
		_water_binding_errors.clear()
		_water_mat_refs.clear()
		_water_base_mats.clear()
		_water_shader_mats.clear()
		_deliver(_water_meshes, _bind_water_surfaces)

	func _push_world_mats(batch: Callable) -> void:
		for mats in [_terrain_arr_mats, _flora_mats, _water_shader_mats]:
			_deliver(mats, batch)

	func _push_wetness_params() -> void:
		_push_world_mats(_apply_wetness_params_to_mat)
		_apply_wetness_to_material_targets()
		sync_dynamic_wet_exposure()

	func _push_shore_params() -> void:
		_push_world_mats(_apply_shore_params_to_mat)
		_deliver(_bound_crowds, _apply_crowd_shore_params)
		_deliver(_bound_actors, _apply_actor_shore_params)

	func _push_aerial_params() -> void:
		_push_world_mats(_apply_aerial_params_to_mat)

	func _apply_water_time_binding(water_time: float, off_y: float) -> void:
		_push_water_param("water_time", water_time)
		_deliver(_water_base_mats, Callable(), "", off_y)
