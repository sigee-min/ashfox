# Layer 2 Godot core: water elevation grid, planar camera pose math, atmosphere stage resolution, and underwater optics.
# @ashfox:water-grid-start
	func _ensure_water_grid() -> void:
		if _water_grid_w > 0:
			return
		var sz: float = maxf(4.0, float(manifest["size"]))
		_water_grid_w = maxi(1, int(ceil(sz / 4.0)))
		_water_grid_y.resize(_water_grid_w * _water_grid_w)
		_water_grid_y.fill(NAN)

	static func _is_lod12_water(mi: MeshInstance3D) -> bool:
		return AshfoxWorldBatch.is_under_lod_tier(mi, null, 1) or AshfoxWorldBatch.is_under_lod_tier(mi, null, 2)

	static func _point_in_tri_2d(px: float, pz: float, a: Vector3, b: Vector3, c: Vector3) -> bool:
		var d0: float = (px - b.x) * (a.z - b.z) - (a.x - b.x) * (pz - b.z)
		var d1: float = (px - c.x) * (b.z - c.z) - (b.x - c.x) * (pz - c.z)
		var d2: float = (px - a.x) * (c.z - a.z) - (c.x - a.x) * (pz - a.z)
		return not ((d0 < -1e-4 or d1 < -1e-4 or d2 < -1e-4) and (d0 > 1e-4 or d1 > 1e-4 or d2 > 1e-4))

	func _mark_water_cell(gx: int, gz: int, y: float) -> void:
		if gx < 0 or gx >= _water_grid_w or gz < 0 or gz >= _water_grid_w:
			return
		var idx: int = gz * _water_grid_w + gx
		var cur: float = _water_grid_y[idx]
		if is_nan(cur) or y > cur:
			_water_grid_y[idx] = y
		_has_water_grid = true

	func _stamp_water_tri(v0: Vector3, v1: Vector3, v2: Vector3, half: float) -> void:
		var n: Vector3 = (v1 - v0).cross(v2 - v0)
		var nlen: float = n.length()
		if nlen < 1e-6 or absf(n.y) < 0.75 * nlen:
			return
		var y: float = (v0.y + v1.y + v2.y) / 3.0
		var x0: int = clampi(int(floor((minf(v0.x, minf(v1.x, v2.x)) + half) / 4.0)), 0, _water_grid_w - 1)
		var x1: int = clampi(int(floor((maxf(v0.x, maxf(v1.x, v2.x)) + half) / 4.0)), 0, _water_grid_w - 1)
		var z0: int = clampi(int(floor((minf(v0.z, minf(v1.z, v2.z)) + half) / 4.0)), 0, _water_grid_w - 1)
		var z1: int = clampi(int(floor((maxf(v0.z, maxf(v1.z, v2.z)) + half) / 4.0)), 0, _water_grid_w - 1)
		if x1 - x0 <= 2 and z1 - z0 <= 2:
			for gz in range(z0, z1 + 1):
				for gx in range(x0, x1 + 1):
					_mark_water_cell(gx, gz, y)
			return
		_mark_water_cell(int(floor((v0.x + half) / 4.0)), int(floor((v0.z + half) / 4.0)), y)
		_mark_water_cell(int(floor((v1.x + half) / 4.0)), int(floor((v1.z + half) / 4.0)), y)
		_mark_water_cell(int(floor((v2.x + half) / 4.0)), int(floor((v2.z + half) / 4.0)), y)
		for gz in range(z0, z1 + 1):
			var pz: float = -half + (float(gz) + 0.5) * 4.0
			for gx in range(x0, x1 + 1):
				if _point_in_tri_2d(-half + (float(gx) + 0.5) * 4.0, pz, v0, v1, v2):
					_mark_water_cell(gx, gz, y)

	func _stamp_water_mesh(mi: MeshInstance3D) -> void:
		if _is_lod12_water(mi) or mi.mesh == null:
			return
		_ensure_water_grid()
		var half: float = maxf(4.0, float(manifest["size"])) * 0.5
		var xform: Transform3D = mi.global_transform
		var m := mi.mesh
		for s in range(m.get_surface_count()):
			var arrays := m.surface_get_arrays(s)
			if arrays.size() <= Mesh.ARRAY_VERTEX:
				continue
			var verts: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
			if verts.is_empty():
				continue
			var indices: PackedInt32Array = arrays[Mesh.ARRAY_INDEX] if arrays.size() > Mesh.ARRAY_INDEX else PackedInt32Array()
			if indices.is_empty():
				var t: int = 0
				while t + 2 < verts.size():
					_stamp_water_tri(xform * verts[t], xform * verts[t + 1], xform * verts[t + 2], half)
					t += 3
			else:
				var t: int = 0
				while t + 2 < indices.size():
					_stamp_water_tri(xform * verts[indices[t]], xform * verts[indices[t + 1]], xform * verts[indices[t + 2]], half)
					t += 3

	func resolve_water_y_at(pos: Vector3) -> float:
		if not _has_water_grid or _water_grid_w <= 0:
			return _water_plane_y
		var half: float = maxf(4.0, float(manifest["size"])) * 0.5
		var cx: int = clampi(int(floor((pos.x + half) / 4.0)), 0, _water_grid_w - 1)
		var cz: int = clampi(int(floor((pos.z + half) / 4.0)), 0, _water_grid_w - 1)
		var direct: float = _water_grid_y[cz * _water_grid_w + cx]
		if not is_nan(direct):
			return direct
		var best: float = NAN
		var best_d2: float = INF
		var x0: int = maxi(0, cx - 2)
		var x1: int = mini(_water_grid_w - 1, cx + 2)
		var z0: int = maxi(0, cz - 2)
		var z1: int = mini(_water_grid_w - 1, cz + 2)
		for gz in range(z0, z1 + 1):
			for gx in range(x0, x1 + 1):
				var y: float = _water_grid_y[gz * _water_grid_w + gx]
				if is_nan(y):
					continue
				var dx: float = float(gx - cx) * 4.0
				var dz: float = float(gz - cz) * 4.0
				var d2: float = dx * dx + dz * dz
				if d2 < best_d2:
					best_d2 = d2
					best = y
		return _water_plane_y if is_nan(best) else best
# @ashfox:water-grid-end

# @ashfox:water-and-atmo-start
	static func _is_water_mesh(node: Node) -> bool:
		if not (node is MeshInstance3D):
			return false
		if AshfoxWorldBatch.is_under_role(node, null, "water"):
			return true
		var mi := node as MeshInstance3D
		var mat := mi.get_active_material(0)
		return mat != null and (mat.resource_name == "world_water" or mat.resource_name == "world_water_cascade")

	func _apply_water_material_cached(mat: Material) -> void:
		if mat == null:
			return
		_track_water_mat(mat)
		for i in range(_water_meshes.size() - 1, -1, -1):
			var mi := _water_meshes[i]
			if mi == null or not is_instance_valid(mi):
				_water_meshes.remove_at(i)
				continue
			(mi as VisualInstance3D).layers = _water_cull_mask
			mi.material_override = mat

	func set_water_material(mat: Material) -> void:
		_water_material = mat
		_apply_water_material_cached(mat)

	func update_water(dt: float, speed: float = ASHFOX_WATER_DEFAULT_FLOW_UPDATE_SPEED) -> void:
		if _disposed or dt <= 0.0:
			return
		_water_time += dt
		if _water_material is ShaderMaterial:
			(_water_material as ShaderMaterial).set_shader_parameter("water_time", _water_time)
			return
		if _water_material is BaseMaterial3D:
			(_water_material as BaseMaterial3D).uv1_offset.y = fmod(_water_time * speed, 1.0)
			return
		for i in range(_water_shader_mats.size() - 1, -1, -1):
			var sm := _water_shader_mats[i]
			if sm == null or not is_instance_valid(sm):
				_water_shader_mats.remove_at(i)
				continue
			sm.set_shader_parameter("water_time", _water_time)
		var off_y: float = fmod(_water_time * speed, 1.0)
		for i in range(_water_base_mats.size() - 1, -1, -1):
			var bm := _water_base_mats[i]
			if bm == null or not is_instance_valid(bm):
				_water_base_mats.remove_at(i)
				continue
			bm.uv1_offset.y = off_y

	static func _surface_count(mi: MeshInstance3D) -> int:
		return mi.mesh.get_surface_count() if mi.mesh != null else 0

	static func _surface_mat(mi: MeshInstance3D, s: int) -> Material:
		var mat := mi.get_active_material(s)
		if mat != null:
			return mat
		return mi.mesh.surface_get_material(s) if mi.mesh != null else null

	static func _is_flora_mat(mat: Material) -> bool:
		return mat != null and (mat.resource_name == "world_flora_mask" or mat.resource_name == "world_leaf_block" or mat.resource_name == "world_scatter")

	static func _is_flora_mesh(node: Node) -> bool:
		if not (node is MeshInstance3D):
			return false
		var role: String = AshfoxWorldBatch.node_role(node)
		if role == "flora_ground" or role == "leaf_shell":
			return true
		var mi := node as MeshInstance3D
		for s in range(_surface_count(mi)):
			if _is_flora_mat(_surface_mat(mi, s)):
				return true
		return _is_flora_mat(mi.get_active_material(0))

	func update_flora(dt: float) -> void:
		if _disposed or dt <= 0.0:
			return
		_flora_time += dt
		_push_flora_param("flora_time", _flora_time)

	func set_time_stage(stage: String) -> Dictionary:
		for s in manifest.get("worldState", {}).get("timeStages", []):
			if str(s.get("stage", "")) == stage:
				active_time_stage = stage
				_apply_atmosphere_stage()
				return s
		return {}

	func set_weather(preset: String) -> Dictionary:
		for w in manifest.get("worldState", {}).get("weatherPresets", []):
			if str(w.get("preset", "")) == preset:
				active_weather = preset
				_apply_atmosphere_stage()
				return w
		return {}

	func _resolve_active_stage() -> Dictionary:
		var stages: Array = manifest.get("worldState", {}).get("timeStages", [])
		var def_name: String = str(manifest.get("worldState", {}).get("defaultStage", ""))
		for s in stages:
			if str(s.get("stage", "")) == active_time_stage:
				return s
		for s in stages:
			if str(s.get("stage", "")) == def_name:
				return s
		for s in stages:
			if str(s.get("stage", "")) == "noon":
				return s
		if not stages.is_empty():
			return stages[0]
		return {"stage": "noon", "sunElevationDeg": ASHFOX_ATMO_FALLBACK_SUN_EL_DEG, "sunAzimuthDeg": ASHFOX_ATMO_FALLBACK_SUN_AZ_DEG, "skyColor": ASHFOX_ATMO_FALLBACK_SKY_COLOR, "horizonColor": ASHFOX_ATMO_FALLBACK_HORIZON_COLOR, "fogColor": ASHFOX_ATMO_FALLBACK_FOG_COLOR, "fogDensity": ASHFOX_ATMO_FALLBACK_FOG_DENSITY}

	func _active_weather_mult() -> float:
		for w in manifest.get("worldState", {}).get("weatherPresets", []):
			if str(w.get("preset", "")) == active_weather:
				return maxf(0.1, float(w.get("fogMultiplier", 1.0)))
		return 1.0

	func update_atmosphere(dt: float) -> void:
		if _disposed or dt <= 0.0:
			return
		_sky_time += dt
		if _sky_mat != null:
			_sky_mat.set_shader_parameter("sky_time", _sky_time)

	func update_underwater_optics(main_cam: Camera3D, water_y: float = NAN) -> float:
		if not is_nan(water_y):
			_water_plane_y = water_y
		if main_cam == null:
			return 0.0
		var t: float = clampf((_water_plane_y + 0.08 - main_cam.global_position.y) / 0.20, 0.0, 1.0)
		var uw: float = t * t * (3.0 - 2.0 * t)
		_push_water_param("water_plane_y", _water_plane_y)
		_push_water_param("underwater_factor", uw)
		if _world_env != null and _world_env.environment != null:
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
		return uw

	func _has_visible_water_in_frustum(main_cam: Camera3D) -> bool:
		if root == null or _water_meshes.is_empty():
			return false
		var planes: Array[Plane] = main_cam.get_frustum()
		for i in range(_water_meshes.size() - 1, -1, -1):
			var mi := _water_meshes[i]
			if mi == null or not is_instance_valid(mi):
				_water_meshes.remove_at(i)
				continue
			if mi.is_visible_in_tree():
				var aabb: AABB = mi.global_transform * mi.get_aabb()
				if main_cam.is_position_in_frustum(aabb.get_center()):
					return true
				var inside := true
				for p in planes:
					if p.is_point_over(aabb.get_support(-p.normal)):
						inside = false
						break
				if inside:
					return true
		return false

	func update_planar_reflection(main_cam: Camera3D) -> void:
		if _disposed or main_cam == null:
			_push_water_param("has_planar_refl", 0.0)
			return
		main_cam.cull_mask |= ASHFOX_REFL_DETAIL_MASK | AshfoxWorldBatch.ASHFOX_INTERIOR_PROP_MASK
		var look_pos: Vector3 = main_cam.global_position + (-main_cam.global_transform.basis.z) * 16.0
		var resolved_y: float = resolve_water_y_at(look_pos) if _has_water_grid else _water_plane_y
		var uw: float = update_underwater_optics(main_cam, resolved_y)
		if uw > 0.5 or main_cam.global_position.y < _water_plane_y + 0.02 or not _has_visible_water_in_frustum(main_cam):
			_has_cached_refl = false
			if _refl_viewport != null:
				_refl_viewport.render_target_update_mode = SubViewport.UPDATE_DISABLED
			_push_water_param("has_planar_refl", 0.0)
			return
		var mp := main_cam.global_position
		var mq := main_cam.global_transform.basis.get_rotation_quaternion()
		if _has_cached_refl and _refl_viewport != null and mp.distance_squared_to(_last_refl_pos) < 0.0004 and mq.angle_to(_last_refl_quat) < 0.0005 and absf(_water_plane_y - _last_refl_water_y) < 0.005 and _refl_skip_frames < 2:
			_refl_skip_frames += 1
			_refl_viewport.render_target_update_mode = SubViewport.UPDATE_DISABLED
			_push_water_param("has_planar_refl", 1.0)
			return
		_refl_skip_frames = 0
		if _refl_viewport == null:
			configure_planar_reflection(main_cam, _water_plane_y, _refl_downsample)
		if _refl_viewport == null or _refl_cam == null:
			return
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
		var mf := -main_cam.global_transform.basis.z
		var mu := main_cam.global_transform.basis.y
		var r_pos := Vector3(mp.x, 2.0 * _water_plane_y - mp.y, mp.z)
		var r_tgt := Vector3(mp.x + mf.x, 2.0 * _water_plane_y - (mp.y + mf.y), mp.z + mf.z)
		var r_up := Vector3(mu.x, -mu.y, mu.z).normalized()
		_refl_cam.look_at_from_position(r_pos, r_tgt, r_up)
		var refl_vp: Projection = _refl_cam.get_camera_projection() * Projection(_refl_cam.global_transform.affine_inverse())
		_has_cached_refl = true
		_last_refl_pos = mp
		_last_refl_quat = mq
		_last_refl_water_y = _water_plane_y
		_push_water_param("reflection_tex", _refl_viewport.get_texture())
		_push_water_param("refl_vp", refl_vp)
		_push_water_param("has_planar_refl", 1.0)

	static func _pack_orient_mask_bits(orient_mask: Array) -> Vector2i:
		var lo: int = 0
		var hi: int = 0
		var n: int = mini(64, orient_mask.size())
		for i in range(n):
			if float(orient_mask[i]) <= 0.5:
				continue
			if i < 32:
				lo |= (1 << i)
			else:
				hi |= (1 << (i - 32))
		if (lo & 0x80000000) != 0:
			lo -= 0x100000000
		if (hi & 0x80000000) != 0:
			hi -= 0x100000000
		return Vector2i(lo, hi)

	var terrain_relief_depths_m := PackedFloat64Array()

	func bind_terrain_atlases(terrain_array: Dictionary, base_tex: Texture2D, ormh_tex: Texture2D, norm_tex: Texture2D, cols: int, rows: int, tile_px: int, layer_count: int, orient_mask: Array = [], pom_scale: float = ASHFOX_POM_SCALE, fade_end: float = ASHFOX_POM_FADE_END_M) -> void:
		var depths = terrain_array.get("pomDepthM")
		if not depths is Array or layer_count <= 0 or depths.size() != layer_count or terrain_array.get("layerCount") != layer_count:
			push_error("Invalid terrain layer relief depths")
			return
		for d in depths:
			if typeof(d) not in [TYPE_INT, TYPE_FLOAT] or not is_finite(d) or d <= 0:
					push_error("Invalid terrain layer relief depths")
					return
		terrain_relief_depths_m = PackedFloat64Array(depths)
		if _shared_base_arr == null and base_tex != null:
			_shared_base_arr = build_terrain_texture_array(base_tex, cols, rows, tile_px, layer_count)
		if _shared_ormh_arr == null and ormh_tex != null:
			_shared_ormh_arr = build_terrain_texture_array(ormh_tex, cols, rows, tile_px, layer_count)
		if _shared_norm_arr == null and norm_tex != null:
			_shared_norm_arr = build_terrain_texture_array(norm_tex, cols, rows, tile_px, layer_count)
		if _shared_base_arr == null:
			return
		for i in range(_terrain_arr_mats.size() - 1, -1, -1):
			var sm := _terrain_arr_mats[i]
			if sm == null or not is_instance_valid(sm):
				_terrain_arr_mats.remove_at(i)
				continue
			_apply_terrain_arr_to_mat(sm, _shared_base_arr, _shared_ormh_arr, _shared_norm_arr, orient_mask, pom_scale, fade_end)
# @ashfox:water-and-atmo-end
