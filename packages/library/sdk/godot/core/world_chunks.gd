	func register_chunk(cx: int, cz: int, node: Node3D, nav_bin := PackedByteArray(), height_bin := PackedByteArray(), sub_bin := PackedByteArray(), glb := PackedByteArray()) -> void:
		if _disposed:
			if node != null:
				node.queue_free()
			return
		var key := "%d_%d" % [cx, cz]
		unload_chunk(cx, cz)
		var water_out: Array = []
		var flora_out: Array = []
		var caster_ids := []
		var body: StaticBody3D = null
		if node != null and root != null:
			root.add_child(node)
			if not glb.is_empty():
				AshfoxWorldBatch.bind_sky_exposure_from_glb(node, glb)
			_index_and_share_scope(node, water_out, flora_out, caster_ids)
			AshfoxWorldBatch.apply_lod_visibility_ranges(node)
			var collider_radius: float = AshfoxWorldBatch.COLLIDER_RADIUS_M
			var meta := _find_chunk_meta(cx, cz)
			if not _has_collider_focus and root.is_inside_tree():
				var vp := root.get_viewport()
				var active_cam := vp.get_camera_3d() if vp != null else null
				if active_cam != null:
					_collider_focus = active_cam.global_position
					_has_collider_focus = true
			if not _has_collider_focus or AshfoxWorldBatch.chunk_dist_sq(meta, cx, cz, float(manifest["size"]), float(manifest["chunkSize"]), _collider_focus) <= collider_radius * collider_radius:
				body = _attach_chunk_colliders(cx, cz, node, height_bin)
			_push_sub_shader_params(node)
		_chunk_cached_nodes[key] = {"water": water_out, "flora": flora_out, "casters": caster_ids}
		_invalidate_columns(cx, cz)
		_chunks[key] = {"cx": cx, "cz": cz, "node": node, "nav": nav_bin, "height": height_bin, "sub": _decode_sub_spans(sub_bin), "collider_body": body}
		if node != null:
			_bind_streamed_scatter(node)
		if not water_out.is_empty():
			_rebuild_shore_map_texture()

	func update_collider_ring(focus: Vector3) -> void:
		if _disposed:
			return
		_collider_focus = focus
		_has_collider_focus = true
		var collider_radius: float = AshfoxWorldBatch.COLLIDER_RADIUS_M
		var attach_sq: float = collider_radius * collider_radius
		var detach_sq: float = AshfoxWorldBatch.COLLIDER_DETACH_RADIUS_M * AshfoxWorldBatch.COLLIDER_DETACH_RADIUS_M
		var world_size: float = float(manifest["size"])
		var chunk_size: float = float(manifest["chunkSize"])
		for key in _chunks.keys():
			var entry: Dictionary = _chunks[key]
			var node: Node3D = entry.get("node", null)
			if node == null or not is_instance_valid(node):
				continue
			var cx: int = int(entry.get("cx", 0))
			var cz: int = int(entry.get("cz", 0))
			var dist_sq: float = AshfoxWorldBatch.chunk_dist_sq(_find_chunk_meta(cx, cz), cx, cz, world_size, chunk_size, focus)
			var body = entry.get("collider_body", null)
			var has_body: bool = body != null and is_instance_valid(body)
			if not has_body and dist_sq <= attach_sq:
				entry["collider_body"] = _attach_chunk_colliders(cx, cz, node, entry.get("height", PackedByteArray()))
			elif has_body and dist_sq > detach_sq:
				(body as StaticBody3D).queue_free()
				entry["collider_body"] = null

	static func _decode_sub_spans(sub_bin: PackedByteArray) -> Dictionary:
		if sub_bin.size() < 12:
			return {}
		if sub_bin[0] != 65 or sub_bin[1] != 83 or sub_bin[2] != 85 or sub_bin[3] != 66:
			return {}
		var version: int = sub_bin.decode_u16(4)
		var sub_res: int = sub_bin.decode_u16(6)
		var span_count: int = sub_bin.decode_u32(8)
		if version != 1 or sub_res <= 0 or sub_bin.size() < 12 + span_count * 12:
			return {}
		var by_cell: Dictionary = {}
		for i in range(span_count):
			var off: int = 12 + i * 12
			var cell_idx: int = sub_bin.decode_u16(off)
			var flags: int = sub_bin[off + 2]
			var sky_access: float = float(sub_bin[off + 3]) / 255.0
			var floor_y: float = sub_bin.decode_float(off + 4)
			var ceiling_y: float = sub_bin.decode_float(off + 8)
			var rec := {
				"walkable": (flags & 1) != 0,
				"portal": (flags & 2) != 0,
				"road": (flags & 4) != 0,
				"skyAccess": sky_access,
				"floorY": floor_y,
				"ceilingY": ceiling_y,
			}
			if not by_cell.has(cell_idx):
				by_cell[cell_idx] = []
			by_cell[cell_idx].append(rec)
		return {"subRes": sub_res, "byCell": by_cell}

	func _build_sub_shader_uniforms() -> Dictionary:
		var openings: Array[Vector4] = []
		var zones_xz: Array[Vector4] = []
		var zones_y: Array[Vector4] = []
		for cave in manifest.get("caves", []):
			for op in cave.get("openings", []):
				var pos: Array = op.get("position", [])
				if openings.size() < ASHFOX_SUB_MAX_OPENINGS and pos.size() >= 3:
					openings.append(Vector4(float(pos[0]), float(pos[1]), float(pos[2]), float(op.get("radius", 3.0))))
			var ent: Array = cave.get("entrance", [])
			if zones_xz.size() < ASHFOX_SUB_MAX_ZONES and ent.size() >= 3:
				var ext: Array = cave.get("exit", ent)
				if ext.size() < 3:
					ext = ent
				var pad: float = maxf(float(cave.get("radius", 3.0)) + 14.0, 18.0)
				var min_x: float = minf(float(ent[0]), float(ext[0])) - pad
				var max_x: float = maxf(float(ent[0]), float(ext[0])) + pad
				var min_z: float = minf(float(ent[2]), float(ext[2])) - pad
				var max_z: float = maxf(float(ent[2]), float(ext[2])) + pad
				var min_y: float = minf(float(ent[1]), float(ext[1])) - pad
				var max_y: float = maxf(float(ent[1]), float(ext[1])) + pad * 0.6
				for ch in cave.get("chambers", []):
					var at: Array = ch.get("at", [])
					var sz: Array = ch.get("size", [pad, pad, pad])
					if at.size() >= 3 and sz.size() >= 3:
						min_x = minf(min_x, float(at[0]) - float(sz[0]) - 4.0)
						max_x = maxf(max_x, float(at[0]) + float(sz[0]) + 4.0)
						min_z = minf(min_z, float(at[2]) - float(sz[2]) - 4.0)
						max_z = maxf(max_z, float(at[2]) + float(sz[2]) + 4.0)
						min_y = minf(min_y, float(at[1]) - 4.0)
						max_y = maxf(max_y, float(at[1]) + float(sz[1]) + 4.0)
				zones_xz.append(Vector4(min_x, min_z, max_x, max_z))
				zones_y.append(Vector4(min_y, max_y, 0.0, 0.0))
		return {"oc": float(openings.size()), "openings": openings, "zc": float(zones_xz.size()), "xz": zones_xz, "y": zones_y}

	func _push_sub_shader_params(scope: Node) -> void:
		if scope == null:
			return
		var info: Dictionary = _build_sub_shader_uniforms()
		var stack: Array = [scope]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MeshInstance3D:
				var mi := cur as MeshInstance3D
				for surface in range(_surface_count(mi)):
					var mat: Material = mi.get_active_material(surface)
					if mat is ShaderMaterial:
						_apply_subterranean_params_to_mat(mat as ShaderMaterial, info)
			for ch in cur.get_children():
				stack.append(ch)

	# @ashfox:water-and-atmo

	func unload_chunk(cx: int, cz: int) -> bool:
		var key := "%d_%d" % [cx, cz]
		if _chunk_cached_nodes.has(key):
			var cached: Dictionary = _chunk_cached_nodes[key]
			_chunk_cached_nodes.erase(key)
			for id in cached.casters:
				_release_caster(id)
			for w in cached.get("water", []):
				_water_meshes.erase(w)
			for f in cached.get("flora", []):
				_flora_meshes.erase(f)
		if not _chunks.has(key):
			return false
		var entry: Dictionary = _chunks[key]
		_invalidate_columns(cx, cz)
		_chunks.erase(key)
		_shelter_grids.erase(key)
		var n = entry.get("node", null)
		if n != null and is_instance_valid(n):
			n.queue_free()
		return true

	func chunks_in_radius(pos: Vector3, view_radius: float = 160.0) -> Array:
		var list: Array = []
		var r_sq: float = view_radius * view_radius
		for c in manifest.get("chunks", []):
			var bmin: Array = c.get("boundsMin", [])
			var bmax: Array = c.get("boundsMax", [])
			if bmin.size() < 3 or bmax.size() < 3:
				continue
			var dx: float = maxf(float(bmin[0]) - pos.x, maxf(0.0, pos.x - float(bmax[0])))
			var dz: float = maxf(float(bmin[2]) - pos.z, maxf(0.0, pos.z - float(bmax[2])))
			if dx * dx + dz * dz <= r_sq:
				list.append(c)
		return list

	# @ashfox:camera-view
	# @ashfox:look
	# @ashfox:lighting
	# @ashfox:points
	# @ashfox:adapter-world

	func get_active_night_lights() -> Array:
		return manifest.get("worldState", {}).get("nightLights", []) if active_time_stage == "night" else []

	func get_active_subterranean_lights() -> Array:
		return manifest.get("worldState", {}).get("subterraneanLights", [])
