	func _sample_surface_height(wx: float, wz: float) -> Variant:
		var world_size: float = float(manifest["size"])
		var chunk_size: float = float(manifest["chunkSize"])
		var half: float = world_size * 0.5
		var cx: int = int(floor((wx + half) / chunk_size))
		var cz: int = int(floor((wz + half) / chunk_size))
		var entry: Dictionary = _chunks.get("%d_%d" % [cx, cz], {})
		var hbin: PackedByteArray = entry.get("height", PackedByteArray())
		var fmt: Dictionary = manifest["heightBin"]
		var n: int = int(fmt["samplesPerAxis"])
		var spacing: float = float(fmt["spacing"])
		if n <= 0 or spacing <= 0.0 or hbin.size() < n * n * 2:
			return null
		var ox: float = -half + float(cx) * chunk_size
		var oz: float = -half + float(cz) * chunk_size
		var fx: float = clampf((wx - ox) / spacing - 0.5, 0.0, float(n - 1))
		var fz: float = clampf((wz - oz) / spacing - 0.5, 0.0, float(n - 1))
		var x0: int = clampi(int(floor(fx)), 0, n - 1)
		var z0: int = clampi(int(floor(fz)), 0, n - 1)
		var x1: int = mini(n - 1, x0 + 1)
		var z1: int = mini(n - 1, z0 + 1)
		var tx: float = clampf(fx - float(x0), 0.0, 1.0)
		var tz: float = clampf(fz - float(z0), 0.0, 1.0)
		var dmin: float = float(fmt["decodeMin"])
		var span_y: float = float(fmt["decodeMax"]) - dmin
		var h00: float = dmin + (float(hbin.decode_u16((z0 * n + x0) * 2)) / 65535.0) * span_y
		var h10: float = dmin + (float(hbin.decode_u16((z0 * n + x1) * 2)) / 65535.0) * span_y
		var h01: float = dmin + (float(hbin.decode_u16((z1 * n + x0) * 2)) / 65535.0) * span_y
		var h11: float = dmin + (float(hbin.decode_u16((z1 * n + x1) * 2)) / 65535.0) * span_y
		return lerpf(lerpf(h00, h10, tx), lerpf(h01, h11, tx), tz)

	func _pick_sub_span(wx: float, wz: float, ref_y: float, require_walkable: bool) -> Dictionary:
		var world_size: float = float(manifest["size"])
		var chunk_size: float = float(manifest["chunkSize"])
		var half: float = world_size * 0.5
		var cx: int = int(floor((wx + half) / chunk_size))
		var cz: int = int(floor((wz + half) / chunk_size))
		var entry: Dictionary = _chunks.get("%d_%d" % [cx, cz], {})
		var sub: Dictionary = entry.get("sub", {})
		var sub_res: int = int(sub.get("subRes", 0))
		if sub_res <= 0:
			return {}
		var ox: float = -half + float(cx) * chunk_size
		var oz: float = -half + float(cz) * chunk_size
		var lx: int = clampi(int(floor(((wx - ox) / chunk_size) * float(sub_res))), 0, sub_res - 1)
		var lz: int = clampi(int(floor(((wz - oz) / chunk_size) * float(sub_res))), 0, sub_res - 1)
		var bucket: Array = sub.get("byCell", {}).get(lz * sub_res + lx, [])
		var best: Dictionary = {}
		var best_score: float = INF
		for rec in bucket:
			var fy: float = float(rec["floorY"])
			var cy: float = float(rec["ceilingY"])
			if cy - fy < 1.5 or (require_walkable and not bool(rec["walkable"])):
				continue
			var inside: bool = ref_y >= fy - 0.8 and ref_y <= cy + 0.35
			var score: float = (0.0 if inside else 1000.0) + absf(fy - ref_y)
			if score < best_score:
				best_score = score
				best = rec
		return best

	func sample_vertical_span_at(wx: float, wz: float, ref_y: float) -> Dictionary:
		var surf: Variant = _sample_surface_height(wx, wz)
		var sub: Dictionary = _pick_sub_span(wx, wz, ref_y, false)
		if not sub.is_empty():
			var fy: float = float(sub["floorY"])
			var cy: float = float(sub["ceilingY"])
			var inside_sub: bool = ref_y >= fy - 0.8 and ref_y <= cy - 0.3
			var closer_sub: bool = surf == null or absf(fy - ref_y) <= absf(float(surf) - ref_y)
			if inside_sub or closer_sub:
				return {"floorY": fy, "ceilingY": cy, "subterranean": true, "skyAccess": float(sub["skyAccess"])}
		if surf == null:
			return {}
		return {"floorY": float(surf), "ceilingY": INF, "subterranean": false, "skyAccess": 1.0}

	func height_at(wx: float, wz: float, ref_y: float = NAN) -> Variant:
		if is_nan(ref_y):
			return _sample_surface_height(wx, wz)
		var surf: Variant = _sample_surface_height(wx, wz)
		var sub: Dictionary = _pick_sub_span(wx, wz, ref_y, true)
		if not sub.is_empty():
			var fy: float = float(sub["floorY"])
			var cy: float = float(sub["ceilingY"])
			if surf == null or (ref_y >= fy - 0.8 and ref_y <= cy - 0.3) or absf(fy - ref_y) <= absf(float(surf) - ref_y):
				return fy
		return surf

	func update_subterranean_atmosphere(camera_pos: Vector3) -> void:
		var span: Dictionary = sample_vertical_span_at(camera_pos.x, camera_pos.z, camera_pos.y)
		var factor: float = 0.0
		if not span.is_empty() and bool(span.get("subterranean", false)) and camera_pos.y <= float(span.get("ceilingY", -INF)) + 0.5:
			factor = clampf(1.0 - float(span.get("skyAccess", 1.0)), 0.0, 1.0)
		_push_water_param("camera_subterranean_factor", factor)

	func is_walkable_at(wx: float, wz: float, ref_y: float = NAN) -> Variant:
		if not is_nan(ref_y):
			var span: Dictionary = sample_vertical_span_at(wx, wz, ref_y)
			if not span.is_empty() and bool(span.get("subterranean", false)):
				var sub: Dictionary = _pick_sub_span(wx, wz, ref_y, false)
				return (not sub.is_empty()) and bool(sub["walkable"]) and (float(sub["ceilingY"]) - float(sub["floorY"]) >= 1.5)
		var world_size: float = float(manifest["size"])
		var chunk_size: float = float(manifest["chunkSize"])
		var half: float = world_size * 0.5
		var cx: int = int(floor((wx + half) / chunk_size))
		var cz: int = int(floor((wz + half) / chunk_size))
		var entry: Dictionary = _chunks.get("%d_%d" % [cx, cz], {})
		var nav: PackedByteArray = entry.get("nav", PackedByteArray())
		if nav.is_empty():
			return null
		var nav_res: int = 0
		for cm in manifest.get("chunks", []):
			if int(cm.get("cx", -1)) == cx and int(cm.get("cz", -1)) == cz:
				nav_res = int(cm.get("navRes", 0))
				break
		if nav_res <= 0:
			return null
		var ox: float = -half + float(cx) * chunk_size
		var oz: float = -half + float(cz) * chunk_size
		var gx: int = clampi(int(floor(((wx - ox) / chunk_size) * float(nav_res))), 0, nav_res - 1)
		var gz: int = clampi(int(floor(((wz - oz) / chunk_size) * float(nav_res))), 0, nav_res - 1)
		var bit: int = gz * nav_res + gx
		return ((nav[bit >> 3] >> (bit & 7)) & 1) == 1

	func find_path(from_pt: Variant, to_pt: Variant) -> Dictionary:
		var nodes: Array = manifest.get("navGraph", {}).get("nodes", [])
		var edges: Array = manifest.get("navGraph", {}).get("edges", [])
		if nodes.is_empty():
			return {"found": false, "totalCost": 0.0, "nodeIds": [], "waypoints": []}
		var start: Dictionary = nodes[0]
		var goal: Dictionary = nodes[0]
		var sd := INF
		var gd := INF
		for n in nodes:
			var np: Array = n.get("position", [0.0, 0.0, 0.0])
			var d0: float = Vector3(float(np[0]), float(np[1]) * 2.5, float(np[2])).distance_to(Vector3(float(from_pt.x), float(from_pt.y) * 2.5, float(from_pt.z))) if from_pt is Vector3 else Vector2(float(np[0]), float(np[2])).distance_to(from_pt as Vector2)
			var d1: float = Vector3(float(np[0]), float(np[1]) * 2.5, float(np[2])).distance_to(Vector3(float(to_pt.x), float(to_pt.y) * 2.5, float(to_pt.z))) if to_pt is Vector3 else Vector2(float(np[0]), float(np[2])).distance_to(to_pt as Vector2)
			if d0 < sd:
				sd = d0
				start = n
			if d1 < gd:
				gd = d1
				goal = n
		var by_id: Dictionary = {}
		var adj: Dictionary = {}
		for n in nodes:
			var nid: String = str(n.get("id", ""))
			by_id[nid] = n
			adj[nid] = []
		for e in edges:
			var ef: String = str(e.get("from", ""))
			var et: String = str(e.get("to", ""))
			var ec: float = float(e.get("cost", 1.0))
			adj[ef].append({"to": et, "cost": ec})
			adj[et].append({"to": ef, "cost": ec})
		var s_id: String = str(start.get("id", ""))
		var g_id: String = str(goal.get("id", ""))
		var dist: Dictionary = {s_id: 0.0}
		var prev: Dictionary = {}
		var open: Array = [s_id]
		while not open.is_empty():
			var cur: String = open[0]
			for candidate in open:
				if float(dist.get(candidate, INF)) < float(dist.get(cur, INF)):
					cur = candidate
			open.erase(cur)
			if cur == g_id:
				break
			for edge in adj.get(cur, []):
				var nd: float = float(dist[cur]) + float(edge["cost"])
				var nt: String = str(edge["to"])
				if nd < float(dist.get(nt, INF)):
					dist[nt] = nd
					prev[nt] = cur
					if not open.has(nt):
						open.append(nt)
		if not dist.has(g_id):
			return {"found": false, "totalCost": 0.0, "nodeIds": [], "waypoints": []}
		var ids: Array = []
		var waypoints: Array = []
		var step := g_id
		while not step.is_empty():
			ids.append(step)
			step = str(prev.get(step, ""))
		ids.reverse()
		for nid in ids:
			var p: Array = by_id[nid].get("position", [0.0, 0.0, 0.0])
			waypoints.append(Vector3(float(p[0]), float(p[1]), float(p[2])))
		return {"found": true, "totalCost": float(dist[g_id]), "nodeIds": ids, "waypoints": waypoints}

	func zones_at(wx: float, wz: float) -> Array:
		var hits: Array = []
		for z in manifest.get("zones", []):
			var b: Dictionary = z.get("bounds", {})
			if wx >= float(b.get("minX", 0.0)) and wx <= float(b.get("maxX", 0.0)) and wz >= float(b.get("minZ", 0.0)) and wz <= float(b.get("maxZ", 0.0)):
				hits.append(z)
		return hits

	static func _encounter_next(s: int) -> int:
		s = (s ^ (s << ASHFOX_ENCOUNTER_XA)) & 0xFFFFFFFF
		s = s ^ (s >> ASHFOX_ENCOUNTER_XB)
		return (s ^ (s << ASHFOX_ENCOUNTER_XC)) & 0xFFFFFFFF

	func roll_encounter(zone_name: String, seed_val: int, time_of_day: String = "any") -> Dictionary:
		var zone: Dictionary = {}
		for z in manifest.get("zones", []):
			if str(z.get("name", "")) == zone_name:
				zone = z
				break
		var entries: Array = zone.get("encounter", {}).get("entries", [])
		var pool: Array = []
		for e in entries:
			var t: String = str(e.get("time", "any"))
			if time_of_day == "any" or t == "any" or t == time_of_day:
				pool.append(e)
		var spawns: Array = zone.get("spawnPoints", [])
		if pool.is_empty() or spawns.is_empty():
			return {}
		var s: int = (int(seed_val) ^ ASHFOX_ENCOUNTER_SEED_MIX) & 0xFFFFFFFF
		if s == 0:
			s = ASHFOX_ENCOUNTER_SEED_MIX
		var total := 0.0
		for e in pool:
			total += float(e.get("weight", 1.0))
		s = _encounter_next(s)
		var pick: float = (float(s) / 4294967296.0) * total
		var chosen: Dictionary = pool[-1]
		for e in pool:
			var w: float = float(e.get("weight", 1.0))
			if pick < w:
				chosen = e
				break
			pick -= w
		var cmin: int = int(chosen.get("countMin", 1))
		var span: int = maxi(0, int(chosen.get("countMax", cmin)) - cmin)
		s = _encounter_next(s)
		var raw_cnt: int = cmin + int(floor((float(s) / 4294967296.0) * float(span + 1)))
		var crowd: int = int(chosen.get("crowd", 0))
		var desired: int = crowd if crowd > 0 else raw_cnt
		var max_act: int = int(zone.get("encounter", {}).get("maxActive", 0))
		var cnt: int = maxi(1, mini(max_act, desired) if max_act > 0 else desired)
		s = _encounter_next(s)
		var sp: Array = spawns[int(floor((float(s) / 4294967296.0) * float(spawns.size())))]
		var pos := Vector3(float(sp[0]), float(sp[1]), float(sp[2]))
		return {"model": str(chosen.get("model", "")), "count": cnt, "position": pos}

	func dispose() -> void:
		if _disposed:
			return
		_disposed = true
		if is_instance_valid(_runtime):
			_runtime._worlds.erase(self)
		_runtime = null
		_restore_lens()
		if _ambience != null:
			_ambience.dispose()
			_ambience = null
		life_models.clear()
		_apply_underwater_fog(0.0)
		_detach_ssr()
		_release_world_materials()
		for c in _bound_crowds.duplicate():
			c.dispose()
		for a in _bound_actors.duplicate():
			if is_instance_valid(a):
				unbind_actor(a)
				if not a.is_queued_for_deletion():
					a.queue_free()
		_bound_actors.clear()
		_dispose_ambient()
		_dispose_points()
		_shelter_grids.clear()
		_shore_tex = null
		_shared_chunk_mats.clear()
		_chunk_cached_nodes.clear()
		_shared_base_arr = null
		_shared_ormh_arr = null
		_shared_norm_arr = null
		_cloud_lut = null
		_detach_camera()
		_camera_subject = null
		_camera_intent = {}
		_world_env = null
		_sun_light = null
		_sky_mat = null
		_look = {}
		_anchor = {}
		_has_water_grid = false
		_water_grid_y.clear()
		_chunk_meta_by_key.clear()
		manifest = {}
		_release_world_nodes()

	func _release_world_nodes() -> void:
		for sn in _settlement_nodes:
			if sn != null and is_instance_valid(sn):
				sn.queue_free()
		_settlement_nodes.clear()
		for k in _chunks.keys():
			var entry: Dictionary = _chunks[k]
			var cb = entry.get("collider_body", null)
			if cb != null and is_instance_valid(cb):
				cb.queue_free()
			var n = entry.get("node", null)
			if n != null and is_instance_valid(n):
				n.queue_free()
		_chunks.clear()
		if root != null and is_instance_valid(root):
			root.queue_free()
		root = null

	func _release_world_materials() -> void:
		_water_shader = null
		_water_by_body.clear()
		_water_material = null
		_water_meshes.clear()
		_water_shader_mats.clear()
		_water_base_mats.clear()
		_water_mat_refs.clear()
		_flora_mats.clear()
		_flora_slots.clear()
		_static_materials.clear()
		_material_refs.clear()
		_baked_materials.clear()
		_terrain_material = null
		_terrain_arr_mats.clear()
