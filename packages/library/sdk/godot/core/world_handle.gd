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
	var _cloud_lut: ImageTexture = null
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
	var _sky_mat: ShaderMaterial = null
	var _sky_time: float = 0.0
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
	var _chunk_cached_nodes: Dictionary = {}
	var _shared_base_arr: Texture2DArray = null
	var _shared_ormh_arr: Texture2DArray = null
	var _shared_norm_arr: Texture2DArray = null
	var _water_grid_y: PackedFloat32Array = PackedFloat32Array()
	var _water_grid_w: int = 0
	var _has_water_grid: bool = false
	var _underwater_mix := 0.0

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

	var _water_surfaces: Dictionary = {}

	func _sync_water_receivers() -> void:
		if _ssr == null:
			return
		var current: Dictionary = {}
		var visible: Array[WaterSurface] = []
		for source in _water_meshes:
			if not is_instance_valid(source) or not source.is_inside_tree():
				continue
			for surface in range(_surface_count(source)):
				var sm: ShaderMaterial = source.get_active_material(surface) as ShaderMaterial
				if sm == null or sm.get_shader_parameter("ggx_roughness") == null:
					continue
				var key: String = "%d/%d" % [source.get_instance_id(), surface]
				var entry: WaterSurface = _water_surfaces.get(key)
				if entry == null or entry.mesh != source.mesh or entry.material != sm or entry.transform != source.global_transform:
					entry = WaterSurface.new(source, surface, sm)
				current[key] = entry
				if entry.count > 0 and source.is_visible_in_tree():
					visible.append(entry)
		_water_surfaces = current
		var clock: Vector3 = Vector3(_motion_seconds(), _wet_rain_intensity, _wet_ripple_time)
		RenderingServer.call_on_render_thread(_ssr.sync.bind(visible, clock))

	var _ssr: WaterSsr
	var _ssr_stack: Compositor

	func _detach_ssr() -> void:
		if _ssr == null:
			return
		var effects: Array[CompositorEffect] = _ssr_stack.compositor_effects
		effects.erase(_ssr)
		_ssr_stack.compositor_effects = effects
		RenderingServer.frame_pre_draw.disconnect(_sync_water_receivers)
		_ssr.enabled = false
		RenderingServer.call_on_render_thread(_ssr.release)
		_water_surfaces.clear()
		_ssr = null
		_ssr_stack = null

	func _bind_ssr(env: Environment) -> void:
		env.ssr_enabled = false
		if _tier.ssrScale <= 0 or RenderingServer.get_current_rendering_method() != "forward_plus":
			return
		if _post_compositor != _world_env.compositor:
			_attach_post()
		if _ssr_stack == _world_env.compositor:
			return
		_detach_ssr()
		_ssr_stack = _world_env.compositor
		_ssr = WaterSsr.new()
		_ssr.tier = _tier
		# Snapshot after all water, weather and transform updates for this frame.
		RenderingServer.frame_pre_draw.connect(_sync_water_receivers)
		var effects: Array[CompositorEffect] = _ssr_stack.compositor_effects
		effects.push_front(_ssr)
		_ssr_stack.compositor_effects = effects
