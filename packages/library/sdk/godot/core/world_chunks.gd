	func _validate_and_decode_chunk_sub(cx: int, cz: int, meta: Dictionary, sub_bin: PackedByteArray) -> Dictionary:
		var raw_sub_path: Variant = meta.get("subBinPath", "")
		var declared_sub := str(raw_sub_path) if raw_sub_path != null else ""
		var sub_raw := sub_bin
		if not declared_sub.is_empty() and sub_raw.is_empty():
			if not AshfoxWorldChunkImport._safe_rel_path(declared_sub):
				return {"ok": false, "error": "Unsafe subBinPath: %s" % declared_sub, "sub": {}}
			if not base_dir.is_empty():
				var full_sub := base_dir.path_join(declared_sub)
				if FileAccess.file_exists(full_sub):
					sub_raw = FileAccess.get_file_as_bytes(full_sub)
		if declared_sub.is_empty() and sub_raw.is_empty():
			return {"ok": true, "error": "", "sub": {}}
		var sub_data := _decode_sub_spans(sub_raw)
		if sub_data.is_empty():
			return {"ok": false, "error": "Invalid or missing ASUB sidecar for chunk (%d, %d)" % [cx, cz], "sub": {}}
		return {"ok": true, "error": "", "sub": sub_data}

	func register_chunk(cx: int, cz: int, node: Node3D, nav_bin := PackedByteArray(), height_bin := PackedByteArray(), sub_bin := PackedByteArray(), glb := PackedByteArray(), gi_bin := PackedByteArray()) -> bool:
		if _disposed:
			if node != null:
				node.queue_free()
			return false
		var key := "%d_%d" % [cx, cz]
		var meta := _find_chunk_meta(cx, cz)
		var gi_res := _validate_and_decode_chunk_gi(cx, cz, meta, gi_bin)
		if not bool(gi_res["ok"]):
			_evict_chunk_gi(cx, cz)
			if node != null:
				node.queue_free()
			push_error(str(gi_res["error"]))
			return false
		var sub_res := _validate_and_decode_chunk_sub(cx, cz, meta, sub_bin)
		if not bool(sub_res["ok"]):
			if node != null:
				node.queue_free()
			push_error(str(sub_res["error"]))
			return false
		var sub_data: Dictionary = sub_res["sub"]
		unload_chunk(cx, cz)
		var water_out: Array = []
		var flora_out := {}
		var caster_ids := []
		var body: StaticBody3D = null
		if node != null and root != null:
			root.add_child(node)
			if not glb.is_empty():
				AshfoxWorldBatch.bind_sky_exposure_from_glb(node, glb)
			_index_and_share_scope(node, water_out, flora_out, caster_ids)
			AshfoxWorldBatch.apply_lod_visibility_ranges(node)
			var collider_radius: float = AshfoxWorldBatch.COLLIDER_RADIUS_M
			if not _has_collider_focus and root.is_inside_tree():
				var vp := root.get_viewport()
				var active_cam := vp.get_camera_3d() if vp != null else null
				if active_cam != null:
					_collider_focus = active_cam.global_position
					_has_collider_focus = true
			if not _has_collider_focus or AshfoxWorldBatch.chunk_dist_sq(meta, cx, cz, float(manifest["size"]), float(manifest["chunkSize"]), _collider_focus) <= collider_radius * collider_radius:
				body = _attach_chunk_colliders(cx, cz, node, height_bin)
		_invalidate_columns(cx, cz)
		_chunks[key] = {
			"cx": cx, "cz": cz, "node": node, "nav": nav_bin, "height": height_bin,
			"sub": sub_data, "gi": gi_res["bytes"], "collider_body": body,
			"water": water_out, "materials": flora_out, "casters": caster_ids,
		}
		_publish_chunk_gi_bricks(cx, cz, gi_res["bricks"] as Array)
		if node != null:
			_bind_streamed_scatter(node, flora_out)
		if not water_out.is_empty():
			_rebuild_shore_map_texture()
		return true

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
		var a: Dictionary = AshfoxWorldWire.ASUB
		if sub_bin.size() < a.headerBytes or sub_bin.slice(0, a.magic.size()) != PackedByteArray(a.magic):
			return {}
		var sub_res: int = sub_bin.decode_u16(a.subResOff)
		var span_count: int = sub_bin.decode_u32(a.countOff)
		if sub_bin.decode_u16(a.versionOff) != a.version or sub_res <= 0 or sub_bin.size() < a.headerBytes + span_count * a.recordBytes:
			return {}
		var by_cell: Dictionary = {}
		for i in range(span_count):
			var off: int = a.headerBytes + i * a.recordBytes
			var cell_idx: int = sub_bin.decode_u16(off + a.cellOff)
			var flags: int = sub_bin[off + a.flagsOff]
			if not by_cell.has(cell_idx):
				by_cell[cell_idx] = []
			by_cell[cell_idx].append({
				"walkable": (flags & a.walkable) != 0,
				"portal": (flags & a.portal) != 0,
				"road": (flags & a.road) != 0,
				"skyAccess": float(sub_bin[off + a.skyOff]) / float(a.skyScale),
				"floorY": sub_bin.decode_float(off + a.floorOff),
				"ceilingY": sub_bin.decode_float(off + a.ceilingOff),
			})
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

	# @ashfox:water-and-atmo

	func unload_chunk(cx: int, cz: int) -> bool:
		var key := "%d_%d" % [cx, cz]
		if not _chunks.has(key):
			return false
		var entry: Dictionary = _chunks[key]
		var had_water: bool = not entry.water.is_empty()
		for id in entry.casters:
			_release_caster(id)
		for w in entry.water:
			_unregister_water_mesh(w)
		_release_materials(entry.materials)
		_evict_chunk_gi(cx, cz)
		_invalidate_columns(cx, cz)
		_chunks.erase(key)
		_shelter_grids.erase(key)
		if had_water:
			_rebuild_water_grid()
			if not _has_water_grid:
				_push_water_param("underwater_factor", 0.0)
				for w in entry.water:
					if is_instance_valid(w) and w is MeshInstance3D:
						for s in range(_surface_count(w)):
							var mat := (w as MeshInstance3D).get_active_material(s)
							if mat is ShaderMaterial:
								mat.set_shader_parameter("underwater_factor", 0.0)
		var n = entry.get("node", null)
		if n != null and is_instance_valid(n):
			n.queue_free()
		return true

	func chunks_in_radius(pos: Vector3, view_radius: float = 160.0) -> Array:
		var list: Array = []
		var r_sq: float = view_radius * view_radius
		var world_size: float = float(manifest["size"])
		var chunk_size: float = float(manifest["chunkSize"])
		for c in manifest.get("chunks", []):
			if c.get("boundsMin", []).size() < 3 or c.get("boundsMax", []).size() < 3:
				continue
			if AshfoxWorldBatch.chunk_dist_sq(c, int(c.get("cx", 0)), int(c.get("cz", 0)), world_size, chunk_size, pos) <= r_sq:
				list.append(c)
		return list

	# @ashfox:look
	# @ashfox:lighting
	# @ashfox:points
	# @ashfox:adapter-world

	func get_active_night_lights() -> Array:
		return manifest.get("worldState", {}).get("nightLights", []) if active_time_stage == "night" else []

	func get_active_subterranean_lights() -> Array:
		return manifest.get("worldState", {}).get("subterraneanLights", [])
