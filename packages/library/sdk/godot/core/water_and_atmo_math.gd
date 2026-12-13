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

	func _rebuild_shore_map_texture() -> void:
		if not _has_water_grid or _water_grid_w <= 0:
			_shore_tex = null
			_shore_bounds = Vector4.ZERO
			_shore_range = Vector4(0.0, 1.0, 0.0, 0.0)
			_push_wetness_params()
			return
		var w: int = _water_grid_w
		var min_h: float = INF
		var max_h: float = -INF
		for i in range(w * w):
			var wy: float = _water_grid_y[i]
			if is_nan(wy):
				continue
			min_h = minf(min_h, wy)
			max_h = maxf(max_h, wy)
		if is_inf(min_h):
			_shore_tex = null
			_shore_bounds = Vector4.ZERO
			_shore_range = Vector4(0.0, 1.0, 0.0, 0.0)
			_push_wetness_params()
			return
		min_h -= 1.0
		max_h += 1.0
		var span_h: float = maxf(1.0, max_h - min_h)
		var data := PackedByteArray()
		data.resize(w * w * 4)
		var dirs: Array = [[-1, 0, 1.0], [1, 0, 1.0], [0, -1, 1.0], [0, 1, 1.0], [-1, -1, 0.72], [1, -1, 0.72], [-1, 1, 0.72], [1, 1, 0.72]]
		for gz in range(w):
			for gx in range(w):
				var idx: int = gz * w + gx
				var wy: float = _water_grid_y[idx]
				var prox: float = 0.0
				if not is_nan(wy):
					prox = 1.0
				else:
					wy = -INF
					for d in dirs:
						var nx: int = gx + int(d[0])
						var nz: int = gz + int(d[1])
						if nx < 0 or nx >= w or nz < 0 or nz >= w:
							continue
						var nw: float = _water_grid_y[nz * w + nx]
						if is_nan(nw):
							continue
						var wt: float = float(d[2])
						if wt > prox or (wt == prox and nw > wy):
							prox = wt
							wy = nw
				var o: int = idx * 4
				if prox > 0.0 and not is_inf(wy):
					var q: int = clampi(int(round(clampf((wy - min_h) / span_h, 0.0, 1.0) * 65535.0)), 0, 65535)
					data[o] = (q >> 8) & 0xFF
					data[o + 1] = q & 0xFF
					data[o + 2] = clampi(int(round(prox * 255.0)), 0, 255)
				data[o + 3] = 255
		var img := Image.create_from_data(w, w, false, Image.FORMAT_RGBA8, data)
		_shore_tex = ImageTexture.create_from_image(img)
		var half: float = maxf(4.0, float(manifest["size"])) * 0.5
		var inv_span: float = 1.0 / maxf(1e-4, float(w) * 4.0)
		_shore_bounds = Vector4(-half, -half, inv_span, inv_span)
		_shore_range = Vector4(min_h, span_h, 1.0, 0.0)
		_push_wetness_params()

	static func _build_chunk_shelter_grid(colliders: Array) -> Dictionary:
		var min_x: float = INF
		var max_x: float = -INF
		var min_z: float = INF
		var max_z: float = -INF
		var count: int = 0
		for c in colliders:
			var kind: String = str(c.get("kind", ""))
			if kind != "structure" and kind != "overhang" and kind != "bridge":
				continue
			var bmin: Array = c.get("min", [])
			var bmax: Array = c.get("max", [])
			if bmin.size() < 3 or bmax.size() < 3:
				continue
			count += 1
			min_x = minf(min_x, float(bmin[0]))
			max_x = maxf(max_x, float(bmax[0]))
			min_z = minf(min_z, float(bmin[2]))
			max_z = maxf(max_z, float(bmax[2]))
		if count == 0:
			return {}
		var cell_size: float = maxf(0.5, ceil((maxf(maxf(0.5, max_x - min_x), maxf(0.5, max_z - min_z)) / 128.0) * 2.0) * 0.5)
		var origin_x: float = floor(min_x / cell_size) * cell_size
		var origin_z: float = floor(min_z / cell_size) * cell_size
		var cols: int = maxi(1, int(ceil((max_x - origin_x) / cell_size)))
		var rows: int = maxi(1, int(ceil((max_z - origin_z) / cell_size)))
		var max_top_y := PackedFloat32Array()
		max_top_y.resize(cols * rows)
		max_top_y.fill(-INF)
		for c in colliders:
			var kind: String = str(c.get("kind", ""))
			if kind != "structure" and kind != "overhang" and kind != "bridge":
				continue
			var bmin: Array = c.get("min", [])
			var bmax: Array = c.get("max", [])
			if bmin.size() < 3 or bmax.size() < 3:
				continue
			var gx0: int = clampi(int(floor((float(bmin[0]) - origin_x) / cell_size)), 0, cols - 1)
			var gx1: int = clampi(int(floor((float(bmax[0]) - 0.0001 - origin_x) / cell_size)), 0, cols - 1)
			var gz0: int = clampi(int(floor((float(bmin[2]) - origin_z) / cell_size)), 0, rows - 1)
			var gz1: int = clampi(int(floor((float(bmax[2]) - 0.0001 - origin_z) / cell_size)), 0, rows - 1)
			if gx1 < gx0:
				gx0 = clampi(int(floor(((float(bmin[0]) + float(bmax[0])) * 0.5 - origin_x) / cell_size)), 0, cols - 1)
				gx1 = gx0
			if gz1 < gz0:
				gz0 = clampi(int(floor(((float(bmin[2]) + float(bmax[2])) * 0.5 - origin_z) / cell_size)), 0, rows - 1)
				gz1 = gz0
			var top_y: float = float(bmax[1])
			for gz in range(gz0, gz1 + 1):
				var row_off: int = gz * cols
				for gx in range(gx0, gx1 + 1):
					if top_y > max_top_y[row_off + gx]:
						max_top_y[row_off + gx] = top_y
		return {"minX": origin_x, "minZ": origin_z, "cellSize": cell_size, "cols": cols, "rows": rows, "maxTopY": max_top_y}

	func _shelter_grid(cx: int, cz: int) -> Dictionary:
		var key := "%d_%d" % [cx, cz]
		if not _shelter_grids.has(key):
			_shelter_grids[key] = _build_chunk_shelter_grid(_find_chunk_meta(cx, cz).get("boxColliders", []))
		return _shelter_grids[key]

	func _is_shelter_col_open(grid: Dictionary, gx: int, gz: int, y: float, check_neighbor: bool = true) -> bool:
		var cols: int = int(grid["cols"])
		var rows: int = int(grid["rows"])
		if gx >= 0 and gx < cols and gz >= 0 and gz < rows:
			var tops: PackedFloat32Array = grid["maxTopY"]
			return tops[gz * cols + gx] < y + 0.35
		if not check_neighbor:
			return true
		var cell: float = float(grid["cellSize"])
		var x: float = float(grid["minX"]) + (float(gx) + 0.5) * cell
		var z: float = float(grid["minZ"]) + (float(gz) + 0.5) * cell
		var half: float = float(manifest["size"]) * 0.5
		var chunk_size: float = float(manifest["chunkSize"])
		var adjacent := _shelter_grid(int(floor((x + half) / chunk_size)), int(floor((z + half) / chunk_size)))
		if adjacent.is_empty():
			return true
		var step: float = float(adjacent["cellSize"])
		return _is_shelter_col_open(adjacent, int(floor((x - float(adjacent["minX"])) / step)), int(floor((z - float(adjacent["minZ"])) / step)), y, false)

	func query_wet_exposure_at(world_pos: Vector3) -> float:
		var pos := root.to_local(world_pos)
		var half: float = float(manifest.get("size", 64.0)) * 0.5
		var chunk_size: float = maxf(1.0, float(manifest.get("chunkSize", 32.0)))
		var cx: int = int(floor((pos.x + half) / chunk_size))
		var cz: int = int(floor((pos.z + half) / chunk_size))
		var key := "%d_%d" % [cx, cz]
		if not _chunks.has(key):
			return 1.0
		var entry: Dictionary = _chunks[key]
		var sub: Dictionary = entry.get("sub", {})
		var sub_res: int = int(sub.get("subRes", 0))
		if sub_res > 0:
			var ox: float = -half + float(cx) * chunk_size
			var oz: float = -half + float(cz) * chunk_size
			var lx: int = clampi(int(floor(((pos.x - ox) / chunk_size) * float(sub_res))), 0, sub_res - 1)
			var lz: int = clampi(int(floor(((pos.z - oz) / chunk_size) * float(sub_res))), 0, sub_res - 1)
			var spans: Array = sub.get("byCell", {}).get(lz * sub_res + lx, [])
			for s in spans:
				if pos.y >= float(s["floorY"]) - 0.8 and pos.y <= float(s["ceilingY"]) + 0.35:
					return 0.0
		var grid := _shelter_grid(cx, cz)
		if grid.is_empty():
			return 1.0
		var cell_size: float = float(grid["cellSize"])
		var cols: int = int(grid["cols"])
		var rows: int = int(grid["rows"])
		var min_x: float = float(grid["minX"])
		var min_z: float = float(grid["minZ"])
		var gx: int = int(floor((pos.x - min_x) / cell_size))
		var gz: int = int(floor((pos.z - min_z) / cell_size))
		if gx < 0 or gx >= cols or gz < 0 or gz >= rows:
			return 1.0
		var tops: PackedFloat32Array = grid["maxTopY"]
		if tops[gz * cols + gx] < pos.y + 0.35:
			return 1.0
		var c_min_x: float = min_x + float(gx) * cell_size
		var c_min_z: float = min_z + float(gz) * cell_size
		var min_edge: float = INF
		if _is_shelter_col_open(grid, gx - 1, gz, pos.y):
			min_edge = minf(min_edge, pos.x - c_min_x)
		if _is_shelter_col_open(grid, gx + 1, gz, pos.y):
			min_edge = minf(min_edge, c_min_x + cell_size - pos.x)
		if _is_shelter_col_open(grid, gx, gz - 1, pos.y):
			min_edge = minf(min_edge, pos.z - c_min_z)
		if _is_shelter_col_open(grid, gx, gz + 1, pos.y):
			min_edge = minf(min_edge, c_min_z + cell_size - pos.z)
		if min_edge < 0.5:
			return 0.28 * (1.0 - maxf(0.0, min_edge) / 0.5)
		return 0.0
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
		var off_y: float = fmod(_water_time * speed, 1.0)
		_apply_water_time_binding(_motion_seconds(), off_y)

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

	func _motion_seconds() -> float:
		return _water_time * float(manifest.get("waterFlowSpeed", 1.0))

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
				var precip: float = float(w.get("precipIntensity", 0.0))
				_wet_target_rain = clampf(precip if precip > 0.0 else 1.0, 0.0, 1.0) if preset == "rain" else 0.0
				_apply_atmosphere_stage()
				_push_wetness_params()
				return w
		return {}

	static func _wet_reflection_tier_index(tier: String) -> float:
		if tier == "off":
			return 0.0
		if tier == "ssr":
			return 2.0
		return 1.0

	static func _wet_approach_moving(y0: float, g0: float, g1: float, dt: float, time_sec: float) -> float:
		var decay: float = exp(-dt / time_sec)
		var lag: float = ((g1 - g0) * time_sec * (1.0 - decay)) / dt
		return g1 + (y0 - g0) * decay - lag

	static func _wet_approach_asym(y0: float, g0: float, g1: float, dt: float, rise_sec: float, fall_sec: float) -> float:
		return _wet_approach_moving(y0, g0, g1, dt, rise_sec if (g0 + g1) * 0.5 > y0 else fall_sec)

	static func _wet_puddle_target(wetness: float) -> float:
		return (maxf(0.0, wetness - ASHFOX_WET_PUDDLE_THRESHOLD) / (1.0 - ASHFOX_WET_PUDDLE_THRESHOLD)) * ASHFOX_WET_PUDDLE_MAX_COVERAGE

	static func _wet_advance_puddles(p0: float, w0: float, w1: float, dt: float) -> float:
		var crosses: bool = (w0 - ASHFOX_WET_PUDDLE_THRESHOLD) * (w1 - ASHFOX_WET_PUDDLE_THRESHOLD) < 0.0
		if not crosses:
			return _wet_approach_asym(p0, _wet_puddle_target(w0), _wet_puddle_target(w1), dt, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC)
		var split: float = (dt * (ASHFOX_WET_PUDDLE_THRESHOLD - w0)) / (w1 - w0)
		var mid: float = _wet_approach_asym(p0, _wet_puddle_target(w0), _wet_puddle_target(ASHFOX_WET_PUDDLE_THRESHOLD), split, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC) if split > 0.0 else p0
		return _wet_approach_asym(mid, _wet_puddle_target(ASHFOX_WET_PUDDLE_THRESHOLD), _wet_puddle_target(w1), dt - split, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC) if dt - split > 0.0 else mid

	func set_wetness(state: Dictionary) -> Dictionary:
		if state.has("rainIntensity"):
			var r: float = float(state["rainIntensity"])
			if not is_nan(r) and not is_inf(r):
				_wet_rain_intensity = clampf(r, 0.0, 1.0)
				_wet_target_rain = _wet_rain_intensity
		if state.has("surfaceWetness"):
			var w: float = float(state["surfaceWetness"])
			if not is_nan(w) and not is_inf(w):
				_wet_surface = clampf(w, 0.0, 1.0)
		if state.has("puddleCoverage"):
			var p: float = float(state["puddleCoverage"])
			if not is_nan(p) and not is_inf(p):
				_wet_puddle = clampf(p, 0.0, 1.0)
		if state.has("reflectionTier"):
			var tier: String = str(state["reflectionTier"])
			if tier == "off" or tier == "puddle_env" or tier == "ssr":
				_wet_reflection_tier = tier
		_push_wetness_params()
		return get_wetness()

	func get_wetness() -> Dictionary:
		return {
			"rainIntensity": _wet_rain_intensity,
			"surfaceWetness": _wet_surface,
			"puddleCoverage": _wet_puddle,
			"reflectionTier": _wet_reflection_tier,
		}

	func update_wetness(dt: float) -> Dictionary:
		if _disposed or dt <= 0.0 or is_nan(dt) or is_inf(dt):
			return get_wetness()
		var steps: int = mini(2048, maxi(1, int(ceil(dt / 0.25))))
		var h: float = dt / float(steps)
		var r0: float = _wet_rain_intensity
		var wetness: float = _wet_surface
		var puddles: float = _wet_puddle
		for i in range(steps):
			var w0: float = wetness
			var ra: float = _wet_target_rain + (r0 - _wet_target_rain) * exp(-(float(i) * h) / ASHFOX_WET_RAIN_RAMP_SEC)
			var rb: float = _wet_target_rain + (r0 - _wet_target_rain) * exp(-(float(i + 1) * h) / ASHFOX_WET_RAIN_RAMP_SEC)
			wetness = _wet_approach_asym(w0, minf(1.0, ra / ASHFOX_WET_SATURATION_RAIN), minf(1.0, rb / ASHFOX_WET_SATURATION_RAIN), h, ASHFOX_WET_WETTING_SEC, ASHFOX_WET_DRYING_SEC)
			puddles = _wet_advance_puddles(puddles, w0, wetness, h)
		_wet_rain_intensity = clampf(_wet_target_rain + (r0 - _wet_target_rain) * exp(-dt / ASHFOX_WET_RAIN_RAMP_SEC), 0.0, 1.0)
		_wet_surface = clampf(wetness, 0.0, 1.0)
		_wet_puddle = clampf(puddles, 0.0, 1.0)
		if _wet_rain_intensity > 0.0 or _wet_surface > 0.0:
			_wet_ripple_time = fmod(_wet_ripple_time + dt, 3600.0)
		_push_wetness_params()
		sync_dynamic_wet_exposure()
		return get_wetness()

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
		_push_sky_param("sky_time", _sky_time)
		update_wetness(dt)

	func update_underwater_optics(main_cam: Camera3D, water_y: float = NAN) -> float:
		if not is_nan(water_y):
			_water_plane_y = water_y
		if main_cam == null:
			return 0.0
		var t: float = clampf((_water_plane_y + 0.08 - main_cam.global_position.y) / 0.20, 0.0, 1.0)
		var uw: float = t * t * (3.0 - 2.0 * t)
		_push_water_param("water_plane_y", _water_plane_y)
		_push_water_param("underwater_factor", uw)
		_apply_underwater_fog(uw)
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
		_ensure_refl_cam_cull_mask(main_cam)
		var look_pos: Vector3 = main_cam.global_position + (-main_cam.global_transform.basis.z) * 16.0
		var resolved_y: float = resolve_water_y_at(look_pos) if _has_water_grid else _water_plane_y
		var uw: float = update_underwater_optics(main_cam, resolved_y)
		if uw > 0.5 or main_cam.global_position.y < _water_plane_y + 0.02 or not _has_visible_water_in_frustum(main_cam):
			_has_cached_refl = false
			_set_planar_refl_enabled(false)
			_push_water_param("has_planar_refl", 0.0)
			return
		var mp := main_cam.global_position
		var mq := main_cam.global_transform.basis.get_rotation_quaternion()
		if _has_cached_refl and _has_planar_refl_target() and mp.distance_squared_to(_last_refl_pos) < 0.0004 and mq.angle_to(_last_refl_quat) < 0.0005 and absf(_water_plane_y - _last_refl_water_y) < 0.005 and _refl_skip_frames < 2:
			_refl_skip_frames += 1
			_set_planar_refl_enabled(false)
			_push_water_param("has_planar_refl", 1.0)
			return
		_refl_skip_frames = 0
		var mf := -main_cam.global_transform.basis.z
		var mu := main_cam.global_transform.basis.y
		var r_pos := Vector3(mp.x, 2.0 * _water_plane_y - mp.y, mp.z)
		var r_tgt := Vector3(mp.x + mf.x, 2.0 * _water_plane_y - (mp.y + mf.y), mp.z + mf.z)
		var r_up := Vector3(mu.x, -mu.y, mu.z).normalized()
		if _render_planar_reflection_pass(main_cam, r_pos, r_tgt, r_up):
			_has_cached_refl = true
			_last_refl_pos = mp
			_last_refl_quat = mq
			_last_refl_water_y = _water_plane_y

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
