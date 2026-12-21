class AshfoxWorldHandle:
	var _runtime: AshfoxRuntime
	var life_models: Dictionary = {}
	var manifest: Dictionary = {}
	var _sub_shader_uniforms: Dictionary
	var base_dir: String = ""
	var root: Node3D = null
	var active_time_stage: String = ""
	var active_weather: String = "clear"
	var _chunks: Dictionary = {}
	var _canopy_node: Node3D = null
	var _settlement_nodes: Array = []
	var _has_collider_focus: bool = false
	var _collider_focus: Vector3 = Vector3.ZERO
	var _water_material: Material = null
	var _water_time: float = 0.0
	var _flora_time: float = 0.0
	var _flora_sun_dir: Vector3
	var _has_aerial_params := false
	var _aerial_sun_dir: Vector3
	var _aerial_sun_color: Color
	var _aerial_sky_color: Color
	var _aerial_horizon_color: Color
	var _aerial_fog_color: Color
	var _aerial_horizon_base: Vector3 = Vector3(0.18, 0.22, 0.28)
	var _aerial_horizon_rayleigh: Vector3 = Vector3.ZERO
	var _aerial_horizon_mie: Vector3 = Vector3.ZERO
	var _aerial_upper_rayleigh: Vector3 = Vector3.ZERO
	var _aerial_fog_density: float
	var _wet_rain_intensity: float = 0.0
	var _wet_target_rain: float = 0.0
	var _wet_surface: float = 0.0
	var _wet_puddle: float = 0.0
	var _wet_ripple_time: float = 0.0
	var _shore_tex: ImageTexture = null
	var _shore_bounds: Vector4 = Vector4.ZERO
	var _shore_range: Vector4 = Vector4(0.0, 1.0, 0.0, 0.0)
	var _bound_crowds: Array = []
	var _bound_actors: Array = []
	var _shelter_grids: Dictionary = {}
	var _chunk_meta_by_key: Dictionary = {}
	var _disposed: bool = false
	var _sun_light: DirectionalLight3D = null
	var _world_env: WorldEnvironment = null
	var _owned_env: Environment = null
	var _owned_sky: Sky = null
	var _owned_sky_mat: PhysicalSkyMaterial = null
	var _mat_snapshots: Array = []
	var _look_report: Dictionary = {}
	var _ambience: AmbiencePlayer
	var _water_plane_y: float = 0.0
	var _water_meshes: Array[MeshInstance3D] = []
	var _water_shader_mats: Array[ShaderMaterial] = []
	var _water_base_mats: Array[BaseMaterial3D] = []
	var _water_mat_refs: Dictionary = {}
	var _flora_mats: Array[ShaderMaterial] = []
	var _flora_slots := {}
	var _material_refs := {}
	var _static_materials := {}
	var _terrain_arr_mats: Array[ShaderMaterial] = []
	var _shared_chunk_mats: Dictionary = {}
	var _shared_base_arr: Texture2DArray = null
	var _shared_ormh_arr: Texture2DArray = null
	var _shared_norm_arr: Texture2DArray = null
	var _water_grid_y: PackedFloat32Array = PackedFloat32Array()
	var _water_grid_w: int = 0
	var _has_water_grid: bool = false
	var _post_graph: AshfoxPostGraph = null
	var _voxel_gi: AshfoxVoxelGi = null
	var _owns_voxel_gi: bool = false
	var _gi_tier_name: String = "balanced"
	var _gi_world_gen: int = 0
	var _gi_chunk_gen: Dictionary = {}
	var _gi_chunk_bricks: Dictionary = {}
	var _gi_blocked_chunks: Dictionary = {}
	var _gi_keys_buf: Array = []
	var _gi_ready: float = 0.0
	var _gi_origin: Vector4 = Vector4.ZERO
	var _gi_grid: Vector4 = Vector4(8.0, 1.0, 1.0, 8.0)
	var _gi_atlas_size: Vector2 = Vector2(800.0, 80.0)
	var _gi_inv_world: Transform3D = Transform3D.IDENTITY
	var _gi_active: bool = false

	func _init(data: Dictionary, dir_path: String, parent_node: AshfoxRuntime) -> void:
		_runtime = parent_node
		manifest = data
		_sub_shader_uniforms = _build_sub_shader_uniforms()
		_gi_keys_buf.resize(AshfoxVoxelGi.MAX_BRICKS)
		for i in range(AshfoxVoxelGi.MAX_BRICKS):
			_gi_keys_buf[i] = Vector4(0.0, 0.0, 0.0, -1.0)
		for cm in manifest.get("chunks", []):
			_chunk_meta_by_key["%d_%d" % [int(cm["cx"]), int(cm["cz"])]] = cm
		base_dir = dir_path
		root = Node3D.new()
		root.name = "world_" + str(data.get("id", "world"))
		if parent_node != null:
			parent_node.add_child(root)
		active_time_stage = str(data.get("worldState", {}).get("defaultStage", ""))
		var presets: Array = data.get("worldState", {}).get("weatherPresets", [])
		if not presets.is_empty():
			_wind_speed = float(presets[0].get("windSpeed", 1.0))
			_weather_wind = Vector2(WEATHER_TUNING.calmWindX, WEATHER_TUNING.calmWindZ) * _wind_speed

	func _find_chunk_meta(cx: int, cz: int) -> Dictionary:
		return _chunk_meta_by_key.get("%d_%d" % [cx, cz], {})

	func life() -> Dictionary:
		return {} if _disposed else manifest.get("worldState", {}).get("life", {})

	func canopy() -> Node3D:
		return _canopy_node if _canopy_node != null and is_instance_valid(_canopy_node) else null

	func acquire_canopy() -> bool:
		if _disposed:
			return false
		if _canopy_node != null and is_instance_valid(_canopy_node):
			return true
		if not manifest.has("canopyFile") or not AshfoxWorldWire._kind_ok(manifest["canopyFile"], AshfoxWorldWire.MANIFEST["canopyFile"]):
			return false
		var rel: String = String(manifest["canopyFile"])
		if base_dir.is_empty() or not AshfoxWorldChunkImport._safe_rel_path(rel):
			return false
		var res: Dictionary = AshfoxWorldChunkImport.import_glb_file(base_dir.path_join(rel), base_dir)
		if not bool(res.get("ok", false)):
			return false
		return register_canopy(res["node"] as Node3D)

	func register_canopy(canopy_node: Node3D) -> bool:
		if _disposed:
			if canopy_node != null and is_instance_valid(canopy_node):
				canopy_node.queue_free()
			return false
		if canopy_node == null or not is_instance_valid(canopy_node):
			return false
		if _canopy_node != null and is_instance_valid(_canopy_node):
			return canopy_node == _canopy_node
		canopy_node.name = "world_canopy"
		canopy_node.set_meta("extras", {"ashfoxRole": "canopy_mist", "ashfoxCastShadow": false})
		var stack: Array = [canopy_node]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is GeometryInstance3D:
				(cur as GeometryInstance3D).cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
			for child in cur.get_children():
				stack.append(child)
		if root != null and canopy_node.get_parent() != root:
			root.add_child(canopy_node)
		_canopy_node = canopy_node
		return true

	func _attach_chunk_colliders(cx: int, cz: int, node: Node3D, height_bin: PackedByteArray) -> StaticBody3D:
		if node == null:
			return null
		var meta := _find_chunk_meta(cx, cz)
		if meta.is_empty():
			return null
		var body := StaticBody3D.new()
		body.name = "AshfoxColliders"
		for b in meta.get("boxColliders", []):
			var bmin: Array = b.get("min", [])
			var bmax: Array = b.get("max", [])
			if bmin.size() < 3 or bmax.size() < 3:
				continue
			var shape := BoxShape3D.new()
			shape.size = Vector3(absf(float(bmax[0]) - float(bmin[0])), absf(float(bmax[1]) - float(bmin[1])), absf(float(bmax[2]) - float(bmin[2])))
			var cs := CollisionShape3D.new()
			cs.shape = shape
			cs.position = Vector3((float(bmin[0]) + float(bmax[0])) * 0.5, (float(bmin[1]) + float(bmax[1])) * 0.5, (float(bmin[2]) + float(bmax[2])) * 0.5)
			body.add_child(cs)
		var fmt: Dictionary = manifest["heightBin"]
		var n: int = int(fmt["samplesPerAxis"])
		if n > 1 and height_bin.size() >= n * n * 2:
			var dmin: float = float(fmt["decodeMin"])
			var span: float = float(fmt["decodeMax"]) - dmin
			var spacing: float = float(fmt["spacing"])
			var data := PackedFloat32Array()
			data.resize(n * n)
			for i in range(n * n):
				data[i] = dmin + (float(height_bin.decode_u16(i * 2)) / 65535.0) * span
			var hm := HeightMapShape3D.new()
			hm.map_width = n
			hm.map_depth = n
			hm.map_data = data
			var hcs := CollisionShape3D.new()
			hcs.shape = hm
			var half_w: float = float(manifest["size"]) * 0.5
			var chunk_s: float = float(manifest["chunkSize"])
			hcs.position = Vector3(-half_w + (float(cx) + 0.5) * chunk_s, 0.0, -half_w + (float(cz) + 0.5) * chunk_s)
			hcs.scale = Vector3(spacing, 1.0, spacing)
			body.add_child(hcs)
		if body.get_child_count() > 0:
			node.add_child(body)
			return body
		body.free()
		return null

	static func _is_under_interior_props(n: Node, stop: Node) -> bool:
		return AshfoxWorldBatch.is_under_role(n, stop, "interior_props")

	static func _is_horizon_or_lod2(mi: MeshInstance3D) -> bool:
		return AshfoxWorldBatch.is_under_lod_tier(mi, null, 2) or AshfoxWorldBatch.is_under_role(mi, null, "horizon") or AshfoxWorldBatch.has_no_shadow_extra(mi)

	static func _material_identity(mat: Material) -> String:
		return "id:" + str(mat.get_instance_id()) if mat.resource_name.is_empty() else "name:" + mat.resource_name

	static func _canonical_mat_key(mi: MeshInstance3D, mat: Material) -> String:
		var lod12 := AshfoxWorldBatch.is_under_lod_tier(mi, null, 1) or AshfoxWorldBatch.is_under_lod_tier(mi, null, 2)
		return _material_identity(mat) + ("|lod12" if lod12 else "|lod0")

	# @ashfox:water-grid

	func _update_view(dt: float, point: Vector3, _candidate: Variant) -> void:
		if _disposed or not root.is_inside_tree() or not is_finite(dt) or dt < 0:
			return
		if _ambience != null:
			_ambience.update(self, point, dt)

	func ensure_post_graph(tier: String = "high") -> AshfoxPostGraph:
		if _post_graph == null:
			_post_graph = AshfoxPostGraph.new(tier)
		else:
			_post_graph.set_tier(tier)
		return _post_graph

	func dispose_post_graph() -> void:
		if _post_graph != null:
			_post_graph.dispose()
			_post_graph = null

	func voxel_gi() -> AshfoxVoxelGi:
		return _voxel_gi if (not _disposed and _gi_tier_name != "mobile") else null

	func gi_active_brick_count() -> int:
		var gi := voxel_gi()
		return gi.active_brick_count() if gi != null else 0

	func _release_owned_voxel_gi() -> void:
		if _owns_voxel_gi and _voxel_gi != null:
			_voxel_gi.dispose()
		_voxel_gi = null
		_owns_voxel_gi = false

	func _clear_gi_uniform_state() -> void:
		_gi_ready = 0.0
		_gi_origin.w = 0.0
		_gi_active = false
		for i in range(_gi_keys_buf.size()):
			_gi_keys_buf[i] = Vector4(0.0, 0.0, 0.0, -1.0)
		_push_gi_params_to_all()

	func _apply_gi_params_to_mat(sm: ShaderMaterial) -> void:
		if sm == null:
			return
		var gi := voxel_gi()
		var tex: ImageTexture = gi.get_packed_texture() if (gi != null and _gi_ready > 0.5) else null
		sm.set_shader_parameter("uAshfoxGiPacked", tex)
		sm.set_shader_parameter("uAshfoxGiAtlasSize", _gi_atlas_size)
		sm.set_shader_parameter("uAshfoxGiReady", _gi_ready)
		sm.set_shader_parameter("uAshfoxGiGrid", _gi_grid)
		sm.set_shader_parameter("uAshfoxGiOrigin", _gi_origin)
		sm.set_shader_parameter("uAshfoxGiInvWorld", _gi_inv_world)
		sm.set_shader_parameter("uAshfoxGiBrickKeys", _gi_keys_buf)

	func _push_gi_params_to_all() -> void:
		for sm in [_terrain_material, _terrain_mid_material, _terrain_far_material]:
			if sm != null and is_instance_valid(sm):
				_apply_gi_params_to_mat(sm)
		for sm in _flora_mats:
			if sm != null and is_instance_valid(sm):
				_apply_gi_params_to_mat(sm)
		for sm in _baked_materials.values():
			if sm != null and is_instance_valid(sm):
				_apply_gi_params_to_mat(sm)

	func _sync_gi_uniforms() -> void:
		var gi := voxel_gi()
		if gi == null or gi.active_brick_count() == 0:
			if _gi_active or _gi_ready > 0.0:
				_clear_gi_uniform_state()
			return
		var layout := gi.get_atlas_layout()
		var origin_v: Vector3 = layout["origin"]
		var count := gi.fill_brick_keys(_gi_keys_buf)
		_gi_grid = Vector4(float(layout["brick_core"]), float(layout["brick_halo"]), float(layout["cell_scale_m"]), float(layout["atlas_cols"]))
		_gi_origin = Vector4(origin_v.x, origin_v.y, origin_v.z, float(count))
		_gi_atlas_size = Vector2(float(layout["atlas_width"]), float(layout["atlas_height"]))
		_gi_inv_world = root.global_transform.affine_inverse() if (root != null and root.is_inside_tree()) else Transform3D.IDENTITY
		_gi_ready = 1.0 if count > 0 else 0.0
		_gi_active = count > 0
		_push_gi_params_to_all()

	func _bump_chunk_gi_gen(key: String) -> int:
		var next := int(_gi_chunk_gen.get(key, 0)) + 1
		_gi_chunk_gen[key] = next
		return next

	func begin_chunk_gi_generation(cx: int, cz: int) -> Vector2i:
		return Vector2i(_gi_world_gen, int(_gi_chunk_gen.get("%d_%d" % [cx, cz], 0)))

	static func _sorted_gi_bricks(bricks: Array) -> Array:
		if bricks.size() <= 1:
			return bricks
		var ordered := bricks.duplicate()
		ordered.sort_custom(func(a: Dictionary, b: Dictionary) -> bool:
			if int(a["cx"]) != int(b["cx"]): return int(a["cx"]) < int(b["cx"])
			if int(a["cy"]) != int(b["cy"]): return int(a["cy"]) < int(b["cy"])
			return int(a["cz"]) < int(b["cz"])
		)
		return ordered

	func _recover_blocked_chunk_gi() -> bool:
		var gi := voxel_gi()
		if gi == null or _gi_blocked_chunks.is_empty() or gi.active_brick_count() >= AshfoxVoxelGi.MAX_BRICKS:
			return false
		var ready: Array = []
		for key in _gi_blocked_chunks.keys():
			var rec: Vector4i = _gi_blocked_chunks[key]
			if rec.z != _gi_world_gen or rec.w != int(_gi_chunk_gen.get(key, 0)) or not _chunks.has(key):
				_gi_blocked_chunks.erase(key)
				continue
			ready.append({"key": key, "rec": rec})
		ready.sort_custom(func(a: Dictionary, b: Dictionary) -> bool:
			var ra: Vector4i = a["rec"]
			var rb: Vector4i = b["rec"]
			if ra.x != rb.x: return ra.x < rb.x
			return ra.y < rb.y
		)
		var uploaded := false
		for item: Dictionary in ready:
			if gi.active_brick_count() >= AshfoxVoxelGi.MAX_BRICKS:
				break
			var key: String = str(item["key"])
			var rec: Vector4i = item["rec"]
			_gi_blocked_chunks.erase(key)
			if rec.z != _gi_world_gen or rec.w != int(_gi_chunk_gen.get(key, 0)) or not _chunks.has(key):
				continue
			var entry: Dictionary = _chunks[key]
			var raw: PackedByteArray = entry.get("gi", PackedByteArray())
			if raw.is_empty():
				continue
			var res := AshfoxVoxelGi.decode_payload_checked(raw, rec.x, rec.y)
			if not bool(res["ok"]):
				continue
			var bricks := _sorted_gi_bricks(res["bricks"] as Array)
			var coords: Array[Vector3i] = []
			var owned := {}
			if _gi_chunk_bricks.has(key):
				for c: Vector3i in _gi_chunk_bricks[key]:
					coords.append(c)
					owned[c] = true
			var chunk_uploaded := false
			var still_blocked := false
			for b: Dictionary in bricks:
				var coord := Vector3i(int(b["cx"]), int(b["cy"]), int(b["cz"]))
				if owned.has(coord) and gi.has_brick(coord):
					continue
				if gi.register_brick(coord, b) >= 0:
					if not owned.has(coord):
						coords.append(coord)
						owned[coord] = true
					chunk_uploaded = true
				elif gi.active_brick_count() >= AshfoxVoxelGi.MAX_BRICKS:
					still_blocked = true
					break
			if chunk_uploaded:
				_gi_chunk_bricks[key] = coords
				uploaded = true
			if still_blocked:
				_gi_blocked_chunks[key] = rec
				break
		if uploaded:
			gi.flush_atlas_textures()
		return uploaded

	func _evict_chunk_gi(cx: int, cz: int) -> void:
		var key := "%d_%d" % [cx, cz]
		_bump_chunk_gi_gen(key)
		_gi_blocked_chunks.erase(key)
		var had_bricks := _gi_chunk_bricks.has(key)
		if had_bricks:
			var coords: Array = _gi_chunk_bricks[key]
			_gi_chunk_bricks.erase(key)
			var gi := voxel_gi()
			if gi != null:
				for c: Vector3i in coords:
					gi.evict_brick(c)
		var recovered := _recover_blocked_chunk_gi()
		if had_bricks or recovered:
			_sync_gi_uniforms()

	func _publish_chunk_gi_bricks(cx: int, cz: int, bricks: Array) -> void:
		var key := "%d_%d" % [cx, cz]
		var gen := _bump_chunk_gi_gen(key)
		_gi_blocked_chunks.erase(key)
		var had_old := _gi_chunk_bricks.has(key)
		if had_old:
			var old_coords: Array = _gi_chunk_bricks[key]
			_gi_chunk_bricks.erase(key)
			var gi_old := voxel_gi()
			if gi_old != null:
				for c: Vector3i in old_coords:
					gi_old.evict_brick(c)
		var gi := voxel_gi()
		if gi == null or bricks.is_empty():
			if had_old:
				_recover_blocked_chunk_gi()
			_sync_gi_uniforms()
			return
		var ordered := _sorted_gi_bricks(bricks)
		var coords: Array[Vector3i] = []
		var blocked := false
		for b: Dictionary in ordered:
			var coord := Vector3i(int(b["cx"]), int(b["cy"]), int(b["cz"]))
			if gi.register_brick(coord, b) >= 0:
				coords.append(coord)
			elif gi.active_brick_count() >= AshfoxVoxelGi.MAX_BRICKS:
				blocked = true
				break
		if not coords.is_empty():
			_gi_chunk_bricks[key] = coords
			gi.flush_atlas_textures()
		if blocked:
			_gi_blocked_chunks[key] = Vector4i(cx, cz, _gi_world_gen, gen)
		elif had_old:
			_recover_blocked_chunk_gi()
		_sync_gi_uniforms()

	func _replay_resident_chunk_gi() -> void:
		var gi := voxel_gi()
		if gi == null:
			return
		var items: Array = []
		for key in _chunks.keys():
			var entry: Dictionary = _chunks[key]
			var raw: PackedByteArray = entry.get("gi", PackedByteArray())
			if not raw.is_empty():
				items.append({"cx": int(entry["cx"]), "cz": int(entry["cz"]), "gi": raw})
		items.sort_custom(func(a: Dictionary, b: Dictionary) -> bool:
			if int(a["cx"]) != int(b["cx"]): return int(a["cx"]) < int(b["cx"])
			return int(a["cz"]) < int(b["cz"])
		)
		var published := false
		for item: Dictionary in items:
			var cx: int = int(item["cx"])
			var cz: int = int(item["cz"])
			var res := AshfoxVoxelGi.decode_payload_checked(item["gi"] as PackedByteArray, cx, cz)
			if bool(res["ok"]):
				_publish_chunk_gi_bricks(cx, cz, res["bricks"] as Array)
				published = true
		if not published:
			_sync_gi_uniforms()

	func _validate_and_decode_chunk_gi(cx: int, cz: int, meta: Dictionary, gi_bin: PackedByteArray) -> Dictionary:
		var meta_err := AshfoxVoxelGi.validate_chunk_meta(meta, cx, cz)
		if meta_err != "":
			return {"ok": false, "error": meta_err, "bytes": PackedByteArray(), "bricks": []}
		var raw := gi_bin
		var declared_path := str(meta.get("giBinPath", ""))
		if not declared_path.is_empty() and raw.is_empty():
			if not base_dir.is_empty():
				var full_path := base_dir.path_join(declared_path)
				if FileAccess.file_exists(full_path):
					raw = FileAccess.get_file_as_bytes(full_path)
			if raw.is_empty():
				return {"ok": false, "error": "Voxel GI payload missing for chunk (%d, %d)" % [cx, cz], "bytes": PackedByteArray(), "bricks": []}
		if raw.is_empty():
			return {"ok": true, "error": "", "bytes": PackedByteArray(), "bricks": []}
		var decoded := AshfoxVoxelGi.decode_payload_checked(raw, cx, cz)
		if not bool(decoded["ok"]):
			return {"ok": false, "error": str(decoded["error"]), "bytes": PackedByteArray(), "bricks": []}
		var bricks: Array = decoded["bricks"]
		if meta.has("giBrickCount") and bricks.size() != int(meta["giBrickCount"]):
			return {"ok": false, "error": "Voxel GI brick count mismatch (%d != %d)" % [bricks.size(), int(meta["giBrickCount"])], "bytes": PackedByteArray(), "bricks": []}
		return {"ok": true, "error": "", "bytes": raw, "bricks": bricks}

	func apply_chunk_gi(cx: int, cz: int, gi_bin: PackedByteArray, token: Vector2i = Vector2i(-1, -1)) -> bool:
		if _disposed:
			return false
		var key := "%d_%d" % [cx, cz]
		if token.x >= 0 and (token.x != _gi_world_gen or token.y != int(_gi_chunk_gen.get(key, 0))):
			return false
		if not _chunks.has(key):
			return false
		var res := _validate_and_decode_chunk_gi(cx, cz, _find_chunk_meta(cx, cz), gi_bin)
		if not bool(res["ok"]):
			_evict_chunk_gi(cx, cz)
			push_error(str(res["error"]))
			return false
		_chunks[key]["gi"] = res["bytes"]
		_publish_chunk_gi_bricks(cx, cz, res["bricks"] as Array)
		return true

	func register_voxel_gi(producer: AshfoxVoxelGi) -> void:
		if _disposed:
			return
		_gi_world_gen += 1
		_gi_chunk_bricks.clear()
		_gi_blocked_chunks.clear()
		if _voxel_gi != producer:
			_release_owned_voxel_gi()
			_voxel_gi = producer
			_owns_voxel_gi = false
		if _voxel_gi != null and _gi_tier_name != "mobile":
			_voxel_gi.set_tier(_gi_tier_name)
			_replay_resident_chunk_gi()
		else:
			_clear_gi_uniform_state()

	func _sync_voxel_gi_for_tier(tier_name: String) -> void:
		if _disposed:
			return
		var prev_tier := _gi_tier_name
		_gi_tier_name = tier_name
		if tier_name == "mobile":
			_gi_world_gen += 1
			_gi_chunk_bricks.clear()
			_gi_blocked_chunks.clear()
			_release_owned_voxel_gi()
			_clear_gi_uniform_state()
			return
		if _voxel_gi == null:
			var p2 := AshfoxRuntime.ashfox_create_phase2_producers(tier_name)
			if p2.has("voxelGi"):
				_gi_world_gen += 1
				_gi_chunk_bricks.clear()
				_gi_blocked_chunks.clear()
				_voxel_gi = p2["voxelGi"] as AshfoxVoxelGi
				_owns_voxel_gi = true
				_replay_resident_chunk_gi()
			return
		_voxel_gi.set_tier(tier_name)
		if prev_tier == "mobile":
			_gi_world_gen += 1
			_gi_chunk_bricks.clear()
			_gi_blocked_chunks.clear()
			_replay_resident_chunk_gi()
		else:
			_sync_gi_uniforms()

	func _dispose_voxel_gi() -> void:
		_gi_world_gen += 1
		_gi_chunk_gen.clear()
		_gi_chunk_bricks.clear()
		_gi_blocked_chunks.clear()
		_release_owned_voxel_gi()
		_clear_gi_uniform_state()
