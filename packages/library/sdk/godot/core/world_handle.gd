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

	func _init(data: Dictionary, dir_path: String, parent_node: AshfoxRuntime) -> void:
		_runtime = parent_node
		manifest = data
		_sub_shader_uniforms = _build_sub_shader_uniforms()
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
