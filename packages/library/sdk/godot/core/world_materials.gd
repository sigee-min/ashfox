	func _register_water_mesh(mi: MeshInstance3D) -> void:
		mi.layers = _water_cull_mask
		if _water_material != null:
			mi.material_override = _water_material
		for surface in range(_surface_count(mi)):
			_track_water_mat(mi.get_active_material(surface))
		_water_meshes.append(mi)

	func _track_water_mat(mat: Material) -> void:
		if mat == null:
			return
		var id: int = mat.get_instance_id()
		if _water_mat_seen.has(id):
			return
		_water_mat_seen[id] = true
		if mat is ShaderMaterial:
			var sm := mat as ShaderMaterial
			_water_shader_mats.append(sm)
			_bind_water_clock(sm, _motion_seconds())
			if _has_aerial_params:
				_apply_aerial_params_to_mat(sm)
			_apply_wetness_params_to_mat(sm)
		elif mat is BaseMaterial3D:
			_water_base_mats.append(mat as BaseMaterial3D)

	func _track_flora_mat(mat: Material) -> void:
		if mat is ShaderMaterial:
			var id: int = mat.get_instance_id()
			if not _flora_mat_seen.has(id):
				_flora_mat_seen[id] = true
				var sm := mat as ShaderMaterial
				_flora_mats.append(sm)
				if _has_aerial_params:
					_apply_aerial_params_to_mat(sm)
				_apply_wetness_params_to_mat(sm)

	func _track_terrain_arr_mat(mat: Material) -> void:
		if mat is ShaderMaterial:
			var id: int = mat.get_instance_id()
			if not _terrain_mat_seen.has(id):
				_terrain_mat_seen[id] = true
				var sm := mat as ShaderMaterial
				_terrain_arr_mats.append(sm)
				if _shared_base_arr != null:
					_apply_terrain_arr_to_mat(sm)
				if _has_aerial_params:
					_apply_aerial_params_to_mat(sm)
				_apply_wetness_params_to_mat(sm)

	func _is_instanced_scatter(node: Node, stop: Node) -> bool:
		var cur := node
		while cur != null:
			if cur.has_meta("ashfox_instanced_scatter") or (cur is MultiMeshInstance3D and AshfoxWorldBatch.node_role(cur) == "scatter_solid"):
				return true
			if cur == stop:
				break
			cur = cur.get_parent()
		return false

	func _scatter_probe(xf: Transform3D) -> float:
		var local := root.to_local(xf.origin) + Vector3(0.0, ASHFOX_SCATTER_WET_PROBE_Y, 0.0)
		return query_wet_exposure_at(root.to_global(local))

	func _bind_streamed_scatter(scope: Node) -> void:
		var stack: Array = [scope]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MultiMeshInstance3D and _is_instanced_scatter(cur, scope):
				_bind_scatter_multimesh(cur)
			elif cur is MeshInstance3D and _is_instanced_scatter(cur, scope):
				var mi := cur as MeshInstance3D
				mi.set_instance_shader_parameter("entity_sky_exposure", _scatter_probe(mi.global_transform))
			for child in cur.get_children():
				stack.append(child)

	func _bind_scatter_multimesh(node: MultiMeshInstance3D) -> void:
		var src := node.multimesh
		if src == null or src.mesh == null:
			return
		var transforms: Array = node.get_meta("ashfox_instance_transforms", [])
		if transforms.is_empty():
			for i in range(src.instance_count):
				transforms.append(src.get_instance_transform(i))
		var mm := MultiMesh.new()
		mm.transform_format = MultiMesh.TRANSFORM_3D
		mm.mesh = src.mesh
		mm.use_custom_data = true
		mm.instance_count = transforms.size()
		mm.visible_instance_count = -1
		# CPU-owned upload buffer avoids GPU readback (also on headless hosts).
		var buffer := PackedFloat32Array()
		for xf: Transform3D in transforms:
			var exposure := _scatter_probe(node.global_transform * xf)
			buffer.append_array(PackedFloat32Array([
				xf.basis.x.x, xf.basis.y.x, xf.basis.z.x, xf.origin.x,
				xf.basis.x.y, xf.basis.y.y, xf.basis.z.y, xf.origin.y,
				xf.basis.x.z, xf.basis.y.z, xf.basis.z.z, xf.origin.z,
				exposure, 0.0, 0.0, 0.0,
			]))
		mm.buffer = buffer
		node.set_meta("ashfox_scatter_buffer", buffer)
		node.remove_meta("ashfox_instance_transforms")
		node.multimesh = mm
		for i in range(mm.mesh.get_surface_count()):
			var mat := mm.mesh.surface_get_material(i)
			if mat is BaseMaterial3D:
				var key := mat.resource_name + "|scatter_instance"
				if not _shared_chunk_mats.has(key):
					_shared_chunk_mats[key] = _build_scatter_shader_mat(mat)
				mat = _shared_chunk_mats[key]
			if mat is ShaderMaterial:
				node.material_override = mat
				_track_flora_mat(mat)
		node.set_instance_shader_parameter("scatter_instance_buffer", true)
		if AshfoxWorldBatch.is_under_lod_tier(node, null, 2):
			node.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF

	func _index_and_share_scope(scope: Node, water_out: Array, flora_out: Array) -> void:
		if scope == null:
			return
		var stack: Array = [scope]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MeshInstance3D:
				var mi := cur as MeshInstance3D
				_register_caster(mi)
				if _is_under_interior_props(cur, scope):
					(cur as GeometryInstance3D).cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
					(cur as GeometryInstance3D).visibility_range_end = AshfoxWorldBatch.INTERIOR_CULL_DIST_M
					(cur as GeometryInstance3D).visibility_range_end_margin = 1.0
					(cur as GeometryInstance3D).visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_DISABLED
					(cur as VisualInstance3D).layers = AshfoxWorldBatch.ASHFOX_INTERIOR_PROP_MASK
				elif _is_horizon_or_lod2(mi):
					(cur as GeometryInstance3D).cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
				if _is_water_mesh(cur):
					_register_water_mesh(mi)
					water_out.append(mi)
					_stamp_water_mesh(mi)
				else:
					var role: String = AshfoxWorldBatch.node_role(cur)
					var surf_count: int = maxi(1, _surface_count(mi))
					var is_ground_flora := role == "flora_ground"
					var is_leaf_block := role == "leaf_shell"
					var has_shadow_surf := false
					var any_micro := false
					var any_flora := false
					for s in range(surf_count):
						var base_mat := _surface_mat(mi, s)
						var ckey: String = _canonical_mat_key(mi, base_mat)
						if not ckey.is_empty():
							if _shared_chunk_mats.has(ckey):
								var shared: Material = _shared_chunk_mats[ckey]
								if shared != null and shared != base_mat:
									mi.set_surface_override_material(s, shared)
									base_mat = shared
							else:
								_shared_chunk_mats[ckey] = base_mat
						var mat_name: String = base_mat.resource_name if base_mat != null else ""
						var is_ground_s := role == "flora_ground" or mat_name == "world_flora_mask"
						var is_leaf_s := role == "leaf_shell" or mat_name == "world_leaf_block"
						var is_scatter_s := mat_name == "world_scatter"
						if is_ground_s:
							is_ground_flora = true
						if is_leaf_s:
							is_leaf_block = true
						if not is_ground_s and not is_leaf_s:
							has_shadow_surf = true
						var is_prop := role == "scatter_solid" or role == "leaf_shell" or role == "structure_shell" or is_scatter_s
						if is_prop and (mi.get_aabb().size.length() * 0.5) < ASHFOX_REFL_MICRO_PROP_RADIUS_M:
							any_micro = true
						_bind_lit_surface(mi, s, role, base_mat)
						if is_scatter_s:
							any_flora = true
							var skey: String = _canonical_mat_key(mi, base_mat) + "|scatter_sh"
							if _shared_chunk_mats.has(skey) and _shared_chunk_mats[skey] is ShaderMaterial:
								mi.set_surface_override_material(s, _shared_chunk_mats[skey])
							else:
								var sm := _build_scatter_shader_mat(base_mat)
								if sm != null:
									mi.set_surface_override_material(s, sm)
									if not skey.begins_with("|"):
										_shared_chunk_mats[skey] = sm
							_track_flora_mat(_surface_mat(mi, s))
						elif is_ground_s or is_leaf_s:
							any_flora = true
							var fkey: String = _canonical_mat_key(mi, base_mat) + "|flora_sh"
							if _shared_chunk_mats.has(fkey) and _shared_chunk_mats[fkey] is ShaderMaterial:
								mi.set_surface_override_material(s, _shared_chunk_mats[fkey])
							else:
								var fm := _build_flora_shader_mat(base_mat, is_ground_s, is_leaf_s, _flora_sun_dir)
								if fm != null:
									mi.set_surface_override_material(s, fm)
									if not fkey.begins_with("|"):
										_shared_chunk_mats[fkey] = fm
							_track_flora_mat(_surface_mat(mi, s))
					if is_ground_flora or any_micro:
						(cur as VisualInstance3D).layers = ASHFOX_REFL_DETAIL_MASK
					if any_flora:
						if (is_ground_flora or is_leaf_block) and not has_shadow_surf and not _is_under_interior_props(cur, scope):
							(cur as GeometryInstance3D).cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
						flora_out.append(mi)
						_flora_meshes.append(mi)
			for child in cur.get_children():
				stack.append(child)

	func bind_crowd(crowd: CrowdHandle) -> void:
		if _disposed or crowd == null:
			return
		if crowd.world != null and crowd.world != self:
			push_error("Crowd already has an owning world")
			return
		crowd.world = self
		if not _bound_crowds.has(crowd):
			_bound_crowds.append(crowd)
		for m in crowd.materials:
			_apply_crowd_wetness_params_to_mat(m)
		crowd.sync_wet_exposure(query_wet_exposure_at)

	func unbind_crowd(crowd: CrowdHandle) -> void:
		_bound_crowds.erase(crowd)
		if crowd.world == self:
			crowd.world = null

	func bind_actor(actor: AshfoxActor) -> void:
		if _disposed or actor == null:
			return
		if actor._wet_world != null and actor._wet_world != self:
			push_error("Actor already has an owning world")
			return
		actor._wet_world = self
		if not _bound_actors.has(actor):
			_bound_actors.append(actor)
		sync_actor_wet_exposure(actor)

	func unbind_actor(actor: AshfoxActor) -> void:
		_bound_actors.erase(actor)
		if actor._wet_world == self:
			actor._wet_world = null

	func sync_actor_wet_exposure(actor: Node3D) -> float:
		if actor == null or not is_instance_valid(actor):
			return 1.0
		var exp: float = query_wet_exposure_at(actor.global_position + Vector3(0.0, 0.9, 0.0))
		var stack: Array = [actor]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur != actor and cur is AshfoxActor:
				continue
			if cur is MeshInstance3D:
				_bind_actor_mesh_wetness(cur as MeshInstance3D, exp)
				_register_caster(cur)
			for ch in cur.get_children():
				stack.append(ch)
		return exp

	func sync_dynamic_wet_exposure() -> void:
		if _disposed:
			return
		for i in range(_bound_crowds.size() - 1, -1, -1):
			var c = _bound_crowds[i]
			if c == null or c.node == null or not is_instance_valid(c.node):
				_bound_crowds.remove_at(i)
				continue
			for m in c.materials:
				_apply_crowd_wetness_params_to_mat(m)
			c.sync_wet_exposure(query_wet_exposure_at)
		for i in range(_bound_actors.size() - 1, -1, -1):
			var a = _bound_actors[i]
			if a == null or not is_instance_valid(a):
				_bound_actors.remove_at(i)
				continue
			sync_actor_wet_exposure(a as Node3D)

	func configure_static_hierarchy(scope: Node, glb := PackedByteArray()) -> void:
		if _disposed or scope == null:
			return
		if not glb.is_empty():
			AshfoxWorldBatch.bind_sky_exposure_from_glb(scope, glb)
		_index_and_share_scope(scope, [], [])
		AshfoxWorldBatch.apply_lod_visibility_ranges(scope)

	func register_structure(scope: Node3D, _structure_id: String = "", glb := PackedByteArray()) -> void:
		if _disposed or scope == null:
			return
		configure_static_hierarchy(scope, glb)

	static func _placement_xform(p: Dictionary) -> Transform3D:
		var raw_pos: Variant = p.get("position", [0.0, 0.0, 0.0])
		var pos: Vector3 = raw_pos if raw_pos is Vector3 else Vector3(float(raw_pos[0]), float(raw_pos[1]), float(raw_pos[2]))
		var yaw: float = deg_to_rad(float(p.get("facingDeg", 0.0)))
		return Transform3D(Basis(Vector3.UP, yaw), pos)

	func register_settlement_structures(structure_scenes: Dictionary, parent: Node3D = null) -> Array:
		var all_placements: Array = []
		for s in manifest.get("settlements", []):
			for p in s.get("placements", []):
				all_placements.append(p)
		return register_structure_placements(all_placements, structure_scenes, parent)

	func register_structure_placements(placements: Array, structure_scenes: Dictionary, parent: Node3D = null) -> Array:
		var spawned: Array = []
		if _disposed or placements.is_empty():
			return spawned
		var grouped: Dictionary = {}
		for p in placements:
			var sid: String = str(p.get("structure", ""))
			if sid.is_empty() or not structure_scenes.has(sid):
				continue
			if not grouped.has(sid):
				grouped[sid] = []
			grouped[sid].append(p)
		var host: Node3D = parent if parent != null else root
		if host == null:
			return spawned
		for sid in grouped.keys():
			var group: Array = grouped[sid]
			var scene_or_node: Variant = structure_scenes[sid]
			var tpl: Node3D = (scene_or_node as PackedScene).instantiate() as Node3D if scene_or_node is PackedScene else (scene_or_node as Node3D).duplicate() as Node3D
			if tpl == null:
				continue
			_index_and_share_scope(tpl, [], [])
			var interiors := AshfoxWorldBatch.extract_interior_parts(tpl)
			for p in group:
				var px := _placement_xform(p)
				for entry in interiors:
					var interior_src: Node3D = entry["node"] as Node3D
					var interior_dup := interior_src.duplicate() as Node3D
					if interior_dup == null:
						continue
					interior_dup.transform = px * (entry["xform"] as Transform3D)
					host.add_child(interior_dup)
					AshfoxWorldBatch.apply_lod_visibility_ranges(interior_dup)
					_settlement_nodes.append(interior_dup)
					spawned.append(interior_dup)
			tpl.queue_free()
		return spawned

	func register_horizon(horizon_node: Node3D, glb := PackedByteArray()) -> void:
		if _disposed or horizon_node == null:
			return
		if root != null and horizon_node.get_parent() != root:
			root.add_child(horizon_node)
		if not glb.is_empty():
			AshfoxWorldBatch.bind_sky_exposure_from_glb(horizon_node, glb)
		var stack: Array = [horizon_node]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MeshInstance3D and _is_water_mesh(cur):
				_register_water_mesh(cur as MeshInstance3D)
			if cur is GeometryInstance3D:
				(cur as GeometryInstance3D).cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
			for child in cur.get_children():
				stack.append(child)
