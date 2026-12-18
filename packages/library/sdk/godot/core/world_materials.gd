	# @ashfox:water

	func _register_water_mesh(mi: MeshInstance3D) -> void:
		_bind_water_surfaces(mi)
		_water_meshes.append(mi)

	func _bind_sub_shader_params(mat: Material) -> void:
		if mat is ShaderMaterial:
			_apply_subterranean_params_to_mat(mat as ShaderMaterial, _sub_shader_uniforms)

	func _track_water_mat(mat: Material) -> void:
		if not (mat is ShaderMaterial or mat is BaseMaterial3D):
			return
		_water_mat_refs[mat] = _water_mat_refs.get(mat, 0) + 1
		if _water_mat_refs[mat] > 1:
			return
		if mat is ShaderMaterial:
			_bind_water_receiver(mat)
			_track_shader(mat, _water_shader_mats)
		elif mat is BaseMaterial3D:
			_water_base_mats.append(mat)

	func _unregister_water_mesh(mi: Variant) -> void:
		_water_meshes.erase(mi)
		if not is_instance_valid(mi):
			return
		for surface in range(_surface_count(mi)):
			var mat: Material = mi.get_active_material(surface)
			if not _water_mat_refs.has(mat):
				continue
			_water_mat_refs[mat] -= 1
			if _water_mat_refs[mat] == 0:
				_water_mat_refs.erase(mat)
				if mat is ShaderMaterial:
					_water_shader_mats.erase(mat)
				else:
					_water_base_mats.erase(mat)
		if _water_meshes.is_empty():
			_water_by_body.clear()

	func _track_shader(sm: ShaderMaterial, mats: Array[ShaderMaterial]) -> void:
		mats.append(sm)
		if _has_aerial_params:
			_apply_aerial_params_to_mat(sm)
		_apply_wetness_params_to_mat(sm)
		_apply_shore_params_to_mat(sm)

	# A scope owns each shared cache key, baked source and shader at most once.
	func _retain_material(owned: Dictionary, key: Variant) -> void:
		if not owned.has(key):
			owned[key] = true
			_material_refs[key] = _material_refs.get(key, 0) + 1

	func _release_materials(owned: Dictionary) -> void:
		for key in owned:
			_material_refs[key] -= 1
			if _material_refs[key] > 0:
				continue
			_material_refs.erase(key)
			if key is ShaderMaterial:
				_release_point_receiver(key)
				var slot: int = _flora_slots[key]
				_flora_slots.erase(key)
				var last: ShaderMaterial = _flora_mats.pop_back()
				if last != key:
					_flora_mats[slot] = last
					_flora_slots[last] = slot
			elif key is BaseMaterial3D:
				_baked_materials.erase(key)
			else:
				_shared_chunk_mats.erase(key)

	func _track_flora_mat(mat: Material, owned: Dictionary) -> void:
		if not mat is ShaderMaterial:
			return
		_retain_material(owned, mat)
		if not _flora_slots.has(mat):
			_flora_slots[mat] = _flora_mats.size()
			_track_shader(mat, _flora_mats)

	func _track_terrain_arr_mat(mat: ShaderMaterial) -> void:
		if _shared_base_arr != null:
			_apply_terrain_arr_to_mat(mat)
		_track_shader(mat, _terrain_arr_mats)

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

	func _bind_streamed_scatter(scope: Node, owned: Dictionary) -> void:
		var stack: Array = [scope]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MultiMeshInstance3D and _is_instanced_scatter(cur, scope):
				_bind_scatter_multimesh(cur, owned)
			elif cur is MeshInstance3D and _is_instanced_scatter(cur, scope):
				var mi := cur as MeshInstance3D
				mi.set_instance_shader_parameter("entity_sky_exposure", _scatter_probe(mi.global_transform))
			for child in cur.get_children():
				stack.append(child)

	func _bind_scatter_multimesh(node: MultiMeshInstance3D, owned: Dictionary) -> void:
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
		var bounds := AABB()
		var local_bounds := mm.mesh.get_aabb()
		for xf: Transform3D in transforms:
			var box := xf * local_bounds
			bounds = box if buffer.is_empty() else bounds.merge(box)
			var exposure := _scatter_probe(node.global_transform * xf)
			buffer.append_array(PackedFloat32Array([
				xf.basis.x.x, xf.basis.y.x, xf.basis.z.x, xf.origin.x,
				xf.basis.x.y, xf.basis.y.y, xf.basis.z.y, xf.origin.y,
				xf.basis.x.z, xf.basis.y.z, xf.basis.z.z, xf.origin.z,
				exposure, 0.0, 0.0, 0.0,
			]))
		mm.buffer = buffer
		node.custom_aabb = bounds
		node.set_meta("ashfox_scatter_buffer", buffer)
		node.remove_meta("ashfox_instance_transforms")
		node.multimesh = mm
		for i in range(mm.mesh.get_surface_count()):
			var mat := mm.mesh.surface_get_material(i)
			if mat is BaseMaterial3D:
				var key := _material_identity(mat) + "|scatter_instance"
				_retain_material(owned, key)
				if not _shared_chunk_mats.has(key):
					_shared_chunk_mats[key] = _build_scatter_shader_mat(mat)
				mat = _shared_chunk_mats[key]
			if mat is ShaderMaterial:
				node.material_override = mat
				_track_scatter_material(mat, owned)
		node.set_instance_shader_parameter("scatter_instance_buffer", true)
		if AshfoxWorldBatch.is_under_lod_tier(node, null, 2):
			node.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF

	func _track_scatter_material(mat: Material, owned: Dictionary) -> void:
		if mat is ShaderMaterial:
			_track_point_receiver(mat)
			_track_flora_mat(mat, owned)

	func _index_and_share_scope(scope: Node, water_out: Array, flora_out: Dictionary, caster_ids: Array = []) -> void:
		if scope == null:
			return
		var stack: Array = [scope]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur is MeshInstance3D or (cur is MultiMeshInstance3D and _is_instanced_scatter(cur, scope)):
				var caster_id := _register_caster(cur as GeometryInstance3D)
				if caster_id != 0:
					caster_ids.append(caster_id)
			if cur is MeshInstance3D:
				var mi := cur as MeshInstance3D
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
					_bind_chunk_mesh(mi, scope, flora_out)
			for child in cur.get_children():
				stack.append(child)

	func _share_surface(mi: MeshInstance3D, s: int, owned: Dictionary) -> Material:
		var base_mat := _surface_mat(mi, s)
		if base_mat == null:
			return null
		var key := _canonical_mat_key(mi, base_mat)
		_retain_material(owned, key)
		if not _shared_chunk_mats.has(key):
			_shared_chunk_mats[key] = base_mat
		var shared: Material = _shared_chunk_mats[key]
		if shared != null and shared != base_mat:
			mi.set_surface_override_material(s, shared)
			return shared
		return base_mat

	func _bind_flora_surface(mi: MeshInstance3D, s: int, mat: Material, scatter: bool, ground: bool, leaf: bool) -> String:
		var key := _canonical_mat_key(mi, mat) + ("|scatter_sh" if scatter else ("|leaf_sh" if leaf else "|flora_sh"))
		var shader_mat := _shared_chunk_mats.get(key) as ShaderMaterial
		if shader_mat == null:
			shader_mat = _build_scatter_shader_mat(mat) if scatter else _build_flora_shader_mat(mat, ground, leaf, _flora_sun_dir)
			if shader_mat == null:
				return ""
			_shared_chunk_mats[key] = shader_mat
		mi.set_surface_override_material(s, shader_mat)
		return key

	func _bind_chunk_mesh(mi: MeshInstance3D, scope: Node, owned: Dictionary) -> void:
		var role := AshfoxWorldBatch.node_role(mi)
		var has_shadow_surface := false
		for s in range(maxi(1, _surface_count(mi))):
			var mat := _share_surface(mi, s, owned)
			var mat_name := mat.resource_name if mat != null else ""
			var is_ground_flora := role == "flora_ground" or mat_name == "world_flora_mask"
			var is_leaf_block := role == "leaf_shell" or mat_name == "world_leaf_block"
			var scatter := mat_name == "world_scatter"
			has_shadow_surface = has_shadow_surface or not is_ground_flora
			if scatter or is_ground_flora or is_leaf_block:
				if mat == null:
					continue
				var key := _bind_flora_surface(mi, s, mat, scatter, is_ground_flora, is_leaf_block)
				if not key.is_empty():
					_retain_material(owned, key)
				if scatter:
					_track_scatter_material(_surface_mat(mi, s), owned)
				else:
					_track_flora_mat(_surface_mat(mi, s), owned)
			else:
				_bind_lit_surface(mi, s, role, mat, owned)
			_bind_sub_shader_params(mi.get_active_material(s))
		if not has_shadow_surface and not _is_under_interior_props(mi, scope):
			mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF

	func bind_crowd(crowd: CrowdHandle) -> void:
		if _disposed or crowd == null or crowd.world == self:
			return
		if crowd.world != null:
			push_error("Crowd already has an owning world")
			return
		crowd.world = self
		_bound_crowds.append(crowd)
		_sync_crowd(crowd)
		_apply_crowd_shore_params(crowd)

	func _sync_crowd(crowd: CrowdHandle) -> void:
		_deliver(crowd.materials, _apply_crowd_wetness)
		crowd.sync_wet_exposure(query_wet_exposure_at)

	func _apply_crowd_shore_params(crowd: CrowdHandle) -> void:
		_deliver(crowd.materials, _apply_shore_params_to_mat)

	func unbind_crowd(crowd: CrowdHandle) -> void:
		_bound_crowds.erase(crowd)
		if crowd.world == self:
			crowd.world = null

	func bind_actor(actor: AshfoxActor) -> void:
		if _disposed or actor == null or actor._wet_world == self:
			return
		if actor._wet_world != null:
			push_error("Actor already has an owning world")
			return
		actor._wet_world = self
		_bound_actors.append(actor)
		actor.tree_exiting.connect(unbind_actor.bind(actor))
		_apply_actor_shore_params(actor)
		sync_actor_wet_exposure(actor)

	func unbind_actor(actor: AshfoxActor) -> void:
		_bound_actors.erase(actor)
		if actor._wet_world == self:
			actor._wet_world = null
			actor.tree_exiting.disconnect(unbind_actor.bind(actor))
			for mi in _actor_meshes(actor):
				_release_actor_mesh(mi)
			_forget_actor_meshes(actor)

	func sync_actor_wet_exposure(actor: Node3D) -> float:
		if actor == null or not is_instance_valid(actor):
			return 1.0
		var exp: float = query_wet_exposure_at(actor.global_position + Vector3(0.0, 0.9, 0.0))
		for mi in _actor_meshes(actor):
			_bind_actor_mesh_wetness(mi, exp)
			_register_caster(mi)
			var release := _release_actor_mesh.bind(mi)
			if mi.mesh != null and not mi.tree_exiting.is_connected(release):
				mi.tree_exiting.connect(release)
		return exp

	func _apply_actor_shore_params(actor: Node3D) -> void:
		for mi in _actor_meshes(actor):
			var owned: Dictionary = mi.get_meta("ashfox_actor_wet_variants", {})
			for surface in owned.keys():
				var entry: Dictionary = owned[surface]
				var sm := entry.get("material") as ShaderMaterial
				if sm != null and not str(entry.get("binding", "")).is_empty() and mi.get_active_material(surface) == sm:
					_apply_shore_params_to_mat(sm)

	func _release_actor_mesh(mi: MeshInstance3D) -> void:
		var release := _release_actor_mesh.bind(mi)
		if mi.tree_exiting.is_connected(release):
			mi.tree_exiting.disconnect(release)
		_release_caster(mi.get_instance_id())
		var owned: Dictionary = mi.get_meta("ashfox_actor_wet_variants", {})
		for entry in owned.values():
			_release_point_receiver(entry.get("material") as ShaderMaterial)

	# Only cache bound actors. A child list change at any depth invalidates
	# discovery synchronously, including reparenting between paired updates.
	var _actor_discovery := {}

	func _forget_actor_meshes(actor: Node3D) -> void:
		if not _actor_discovery.has(actor):
			return
		var invalidate := _forget_actor_meshes.bind(actor)
		for node: Node in _actor_discovery[actor].nodes:
			if is_instance_valid(node) and node.child_order_changed.is_connected(invalidate):
				node.child_order_changed.disconnect(invalidate)
		_actor_discovery.erase(actor)

	func _actor_meshes(actor: Node3D) -> Array[MeshInstance3D]:
		if _actor_discovery.has(actor):
			return _actor_discovery[actor].meshes
		var cache: bool = actor is AshfoxActor and actor._wet_world == self
		var nodes: Array[Node] = []
		var invalidate := _forget_actor_meshes.bind(actor)
		var meshes: Array[MeshInstance3D] = []
		var stack: Array = [actor]
		while not stack.is_empty():
			var cur: Node = stack.pop_back()
			if cur != actor and cur is AshfoxActor:
				continue
			if cache:
				nodes.append(cur)
				cur.child_order_changed.connect(invalidate)
			if cur is MeshInstance3D:
				meshes.append(cur)
			for ch in cur.get_children():
				stack.append(ch)
		if cache:
			_actor_discovery[actor] = {"nodes": nodes, "meshes": meshes}
		return meshes

	func sync_dynamic_wet_exposure() -> void:
		if _disposed:
			return
		_deliver(_bound_crowds, _sync_crowd)
		_deliver(_bound_actors, sync_actor_wet_exposure)

	func configure_static_hierarchy(scope: Node, glb := PackedByteArray()) -> void:
		if _disposed or scope == null:
			return
		if not glb.is_empty():
			AshfoxWorldBatch.bind_sky_exposure_from_glb(scope, glb)
		_index_and_share_scope(scope, [], _static_materials)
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
			_index_and_share_scope(tpl, [], _static_materials)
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

	var _terrain_material: ShaderMaterial
	var _baked_materials := {}

	func _baked_surface_material(mat: BaseMaterial3D, atlas: Dictionary, owned: Dictionary) -> ShaderMaterial:
		_retain_material(owned, mat)
		if not _baked_materials.has(mat):
			var sm := _build_actor_shader_mat(mat)
			_track_point_receiver(sm)
			if not atlas.is_empty():
				_bind_surface_layers(sm, atlas)
			_baked_materials[mat] = sm
		_track_flora_mat(_baked_materials[mat], owned)
		return _baked_materials[mat]
