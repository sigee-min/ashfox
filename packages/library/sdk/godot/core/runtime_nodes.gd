func enable_hot_reload(dev_server_url: String = "http://127.0.0.1:4173", poll_interval_sec: float = 0.5) -> void:
	disable_hot_reload()
	_hot_reload_enabled = true
	_hot_reload_url = dev_server_url.trim_suffix("/")
	_hot_reload_poll_interval = maxf(0.1, poll_interval_sec)
	_hot_reload_timer = 0.0
	_hot_reload_http = HTTPRequest.new()
	_hot_reload_http.name = "AshfoxHotReloadHttp"
	_hot_reload_http.request_completed.connect(_on_hot_reload_completed)
	add_child(_hot_reload_http)
	_connect_sse()
	_request_latest_event()

func disable_hot_reload() -> void:
	_hot_reload_enabled = false
	_hot_reload_in_flight = false
	_sse_buffer = ""
	_sse_streaming = false
	if _sse_client != null:
		_sse_client.close()
		_sse_client = null
	if _hot_reload_http != null and is_instance_valid(_hot_reload_http):
		if _hot_reload_http.request_completed.is_connected(_on_hot_reload_completed):
			_hot_reload_http.request_completed.disconnect(_on_hot_reload_completed)
		_hot_reload_http.cancel_request()
		_hot_reload_http.queue_free()
	_hot_reload_http = null

func dispose() -> void:
	_disposed = true
	disable_hot_reload()
	for actor in _actors:
		if is_instance_valid(actor):
			actor.queue_free()
	_actors.clear()
	for crowd in _crowds:
		crowd.dispose()
	_crowds.clear()
	_bat_cache.clear()
	for world in _worlds:
		world.dispose()
	_worlds.clear()
	for entry in _active_vfx:
		if is_instance_valid(entry["node"]):
			entry["node"].queue_free()
	_active_vfx.clear()
	for pool in _vfx_pools.values():
		for node in pool:
			if is_instance_valid(node):
				node.queue_free()
	_vfx_pools.clear()
	_vfx_scenes.clear()
	_vfx_specs.clear()
	_audio_streams.clear()

func _exit_tree() -> void:
	dispose()

func _connect_sse() -> void:
	if not _hot_reload_enabled or _hot_reload_url.is_empty():
		return
	var stripped := _hot_reload_url.replace("http://", "")
	var host_port := stripped.split("/")[0]
	var parts := host_port.split(":")
	var host: String = parts[0] if parts.size() > 0 else "127.0.0.1"
	var port: int = int(parts[1]) if parts.size() > 1 else 4173
	_sse_client = HTTPClient.new()
	if _sse_client.connect_to_host(host, port) != OK:
		_sse_client = null

func _request_latest_event() -> void:
	if _hot_reload_enabled and not _hot_reload_url.is_empty() and _hot_reload_http != null and not _hot_reload_in_flight:
		_hot_reload_in_flight = true
		_hot_reload_http.request(_hot_reload_url + "/events/latest.json")

func _process_hot_reload_payload(payload: String) -> bool:
	var applied := false
	for raw_line in payload.split("\n"):
		var line := raw_line.strip_edges()
		if line.is_empty():
			continue
		var json_text := line.substr(5).strip_edges() if line.begins_with("data:") else line
		if not json_text.begins_with("{"):
			continue
		var parsed = JSON.parse_string(json_text)
		if typeof(parsed) != TYPE_DICTIONARY:
			continue
		if str(parsed.get("type", "")) != "asset_updated":
			if str(parsed.get("kind", "")) == "ready":
				_request_latest_event()
			continue
		var next_hash := str(parsed.get("hash", ""))
		if next_hash.is_empty() or next_hash == _last_hot_reload_hash:
			continue
		_last_hot_reload_hash = next_hash
		applied = true
		asset_updated.emit(parsed)
	return applied

func _on_hot_reload_completed(_result: int, response_code: int, _headers: PackedStringArray, body: PackedByteArray) -> void:
	_hot_reload_in_flight = false
	if not _hot_reload_enabled or response_code != 200:
		return
	_process_hot_reload_payload(body.get_string_from_utf8())

func _tick_hot_reload(dt: float) -> void:
	if not _hot_reload_enabled:
		return
	if _sse_client != null:
		_sse_client.poll()
		var st := _sse_client.get_status()
		if st == HTTPClient.STATUS_CONNECTED and not _sse_streaming:
			_sse_streaming = true
			_sse_client.request(HTTPClient.METHOD_GET, "/events", [])
		elif st == HTTPClient.STATUS_BODY:
			var chunk := _sse_client.read_response_body_chunk()
			if chunk.size() > 0:
				_sse_buffer += chunk.get_string_from_utf8()
				var nl := _sse_buffer.rfind("\n")
				if nl >= 0:
					_process_hot_reload_payload(_sse_buffer.substr(0, nl + 1))
					_sse_buffer = _sse_buffer.substr(nl + 1)
		elif st == HTTPClient.STATUS_CANT_CONNECT or st == HTTPClient.STATUS_CONNECTION_ERROR or st == HTTPClient.STATUS_DISCONNECTED:
			_sse_client.close()
			_sse_client = null
			_sse_streaming = false
	_hot_reload_timer += dt
	if _sse_client == null and _hot_reload_timer >= _hot_reload_poll_interval:
		_hot_reload_timer = 0.0
		_request_latest_event()


# remove() swaps the last instance into the freed slot and returns its former index.
class InstancedHandle:
	extends RefCounted
	var node: MultiMeshInstance3D = null
	var count: int = 0

	func _init(target: MultiMeshInstance3D, initial: int) -> void:
		node = target
		count = initial

	func capacity() -> int:
		return node.multimesh.instance_count if is_instance_valid(node) else 0

	func add(xform: Transform3D) -> int:
		if count >= capacity():
			return -1
		node.multimesh.set_instance_transform(count, xform)
		count += 1
		node.multimesh.visible_instance_count = count
		return count - 1

	func set_transform(index: int, xform: Transform3D) -> void:
		if index >= 0 and index < count:
			node.multimesh.set_instance_transform(index, xform)

	func remove(index: int) -> int:
		if index < 0 or index >= count:
			return -1
		var last := count - 1
		if index != last:
			node.multimesh.set_instance_transform(index, node.multimesh.get_instance_transform(last))
		count = last
		node.multimesh.visible_instance_count = count
		return last

	func dispose() -> void:
		if is_instance_valid(node):
			node.queue_free()
		node = null
		count = 0

static func _build_crowd_shader_code(transparency_mode: int = BaseMaterial3D.TRANSPARENCY_DISABLED, cull_mode: int = BaseMaterial3D.CULL_BACK) -> String:
	var header := "shader_type spatial;\n"
	if cull_mode == BaseMaterial3D.CULL_DISABLED:
		header += "render_mode cull_disabled;\n"
	elif cull_mode == BaseMaterial3D.CULL_FRONT:
		header += "render_mode cull_front;\n"
	var frag := "void fragment() {\n\tvec4 albedo = (u_has_albedo ? texture(u_albedo_tex, UV) : vec4(1.0)) * u_albedo_color;\n\tvec3 col = albedo.rgb;\n\tfloat rough = 0.78;\n\tvec3 wn = normalize(v_wet_world_norm);\n\tfloat wet_mask = ashfoxWetSkyMask(v_sky_exposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);\n\tif (wet_mask > 0.0) {\n\t\tashfoxApplyWetnessPbr(col, rough, wn, wet_mask, 0.0, 0.75, vec4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN));\n\t}\n\tALBEDO = col;\n\tROUGHNESS = rough;\n"
	if transparency_mode == BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR or transparency_mode == BaseMaterial3D.TRANSPARENCY_ALPHA_HASH:
		frag += "\tALPHA = albedo.a;\n\tALPHA_SCISSOR_THRESHOLD = u_alpha_cutoff;\n"
	elif transparency_mode == BaseMaterial3D.TRANSPARENCY_ALPHA or transparency_mode == BaseMaterial3D.TRANSPARENCY_ALPHA_DEPTH_PRE_PASS:
		frag += "\tALPHA = albedo.a;\n"
	frag += "}"
	return header + CROWD_SHADER_BASE + "\n" + frag

# @ashfox:bat-limits
static func _valid_bat_size(data: PackedByteArray, width: int, height: int) -> bool:
	return width > 0 and width <= BAT_MAX_AXIS and width % 3 == 0 and height > 0 and height <= BAT_MAX_AXIS and data.size() <= BAT_MAX_BYTES and data.size() == width * height * 8

static func load_bat_texture(bat_bytes: PackedByteArray, width: int, height: int) -> ImageTexture:
	if not _valid_bat_size(bat_bytes, width, height):
		return null
	var img := Image.create_from_data(width, height, false, Image.FORMAT_RGBAH, bat_bytes)
	return ImageTexture.create_from_image(img)

# Motion can also contain -1. Verify directory padding and packed lookup addresses.
static func _bat_motion_limit(data: PackedByteArray, width: int, height: int) -> int:
	var bases := {}
	for off in range(data.size() - width * 8, data.size(), 24):
		if data.decode_u64(off + 8) != 0 or data.decode_u64(off + 16) != 0:
			return height
		if data.decode_u64(off) == 0:
			continue
		if data.decode_half(off + 4) != -1.0:
			return height
		var digits := Vector3(data.decode_half(off), data.decode_half(off + 2), data.decode_half(off + 6)) * 256.0
		if digits != digits.floor() or digits != digits.clamp(Vector3.ZERO, Vector3.ONE * 255.0):
			return 0
		bases[int(digits.x) + (int(digits.y) << 8) + (int(digits.z) << 16)] = true
	if bases.is_empty():
		return height
	var frames := int(float(bases.keys().min()) / width)
	for i in range(bases.size()):
		if not bases.has((width + i) * frames):
			return 0
	return frames if frames + ceili(float(frames * bases.size()) / width) + 1 == height else 0

# Clips tile a dense prefix. Lookup texels and the panel directory follow it.
static func _bat_affine_rows(clips: Dictionary, limit: int) -> int:
	var spans := {}
	for clip in clips.values():
		if not clip is Dictionary or not AshfoxWorldWire._whole(clip.get("startRow"), 0) or not AshfoxWorldWire._whole(clip.get("frameCount"), 1):
			return 0
		var start := int(clip.startRow)
		var frames := int(clip.frameCount)
		if spans.has(start) or start >= limit or frames > limit - start:
			return 0
		spans[start] = frames
	var rows := 0
	for i in range(spans.size()):
		if not spans.has(rows):
			return 0
		rows += int(spans[rows])
	return rows

class BatSample:
	var data: PackedByteArray
	var rows: int
	var texture: ImageTexture
	var boxes := {}

# Keep a bounded runtime-local cache. Snapshot caller-owned bytes so replacing
# a sidecar in place invalidates both its GPU upload and its rest-box results.
var _bat_cache: Array[BatSample] = []

func _bat_sample(data: PackedByteArray, width: int, height: int, clips: Dictionary) -> BatSample:
	if not _valid_bat_size(data, width, height):
		return null
	var rows := _bat_affine_rows(clips, _bat_motion_limit(data, width, height))
	if rows == 0:
		return null
	var size := data.size()
	for entry in _bat_cache:
		if entry.rows == rows and entry.texture.get_width() == width and entry.data == data:
			_bat_cache.erase(entry)
			_bat_cache.append(entry)
			return entry
		size += entry.data.size()
	while _bat_cache.size() >= 8 or size > BAT_MAX_BYTES:
		size -= _bat_cache[0].data.size()
		_bat_cache.pop_front()
	var sample := BatSample.new()
	sample.data = data.duplicate()
	sample.rows = rows
	sample.texture = load_bat_texture(sample.data, width, height)
	_bat_cache.append(sample)
	return sample

static func _compute_bat_aabb(sample: BatSample, rest_aabb: AABB) -> AABB:
	if sample.boxes.has(rest_aabb):
		return sample.boxes[rest_aabb]
	var bones := int(float(sample.texture.get_width()) / 3.0)
	var data := sample.data
	var center := rest_aabb.get_center()
	var ext := rest_aabb.size * 0.5
	var out_aabb := rest_aabb
	for r in range(sample.rows):
		for b in range(bones):
			var off: int = (r * bones + b) * 24
			var r0 := Vector3(data.decode_half(off), data.decode_half(off + 2), data.decode_half(off + 4))
			var r1 := Vector3(data.decode_half(off + 8), data.decode_half(off + 10), data.decode_half(off + 12))
			var r2 := Vector3(data.decode_half(off + 16), data.decode_half(off + 18), data.decode_half(off + 20))
			var tc := Vector3(r0.dot(center) + data.decode_half(off + 6), r1.dot(center) + data.decode_half(off + 14), r2.dot(center) + data.decode_half(off + 22))
			var te := Vector3(r0.abs().dot(ext), r1.abs().dot(ext), r2.abs().dot(ext))
			out_aabb = out_aabb.merge(AABB(tc - te, te * 2.0))
	if sample.boxes.size() >= 32:
		sample.boxes.clear()
	sample.boxes[rest_aabb] = out_aabb
	return out_aabb

static func _extract_surface_appearance(mesh: Mesh, surface_idx: int) -> Dictionary:
	var src_mat := mesh.surface_get_material(surface_idx) if mesh != null else null
	if src_mat is BaseMaterial3D:
		return {"tex": src_mat.albedo_texture, "color": src_mat.albedo_color, "transparency": src_mat.transparency, "alpha_cutoff": src_mat.alpha_scissor_threshold, "cull_mode": src_mat.cull_mode}
	if src_mat is ShaderMaterial:
		var tex = src_mat.get_shader_parameter("u_albedo_tex")
		if tex == null:
			tex = src_mat.get_shader_parameter("albedo_texture")
		var col = src_mat.get_shader_parameter("u_albedo_color")
		var cutoff_param = src_mat.get_shader_parameter("u_alpha_cutoff")
		var mode := BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR if cutoff_param != null else BaseMaterial3D.TRANSPARENCY_DISABLED
		return {"tex": tex, "color": col if col is Color else Color.WHITE, "transparency": mode, "alpha_cutoff": float(cutoff_param) if cutoff_param != null else 0.5, "cull_mode": BaseMaterial3D.CULL_BACK}
	return {"tex": null, "color": Color.WHITE, "transparency": BaseMaterial3D.TRANSPARENCY_DISABLED, "alpha_cutoff": 0.5, "cull_mode": BaseMaterial3D.CULL_BACK}

static func _crowd_vec3(value: Variant, fallback: Vector3) -> Vector3:
	if value is Array and value.size() == 3:
		return Vector3(float(value[0]), float(value[1]), float(value[2]))
	return fallback

func _crowd_materials(node: MultiMeshInstance3D, mesh: Mesh, bat_tex: ImageTexture, norm_scale: Vector3, material: ShaderMaterial) -> Array:
	var mats: Array = []
	if material != null:
		var owned := material.duplicate() as ShaderMaterial
		node.material_override = owned
		mats.append(owned)
	else:
		var shader_cache: Dictionary = {}
		var surf_count := mesh.get_surface_count() if mesh != null else 0
		var pass_count := maxi(1, surf_count)
		for s in range(pass_count):
			var app := _extract_surface_appearance(mesh if s < surf_count else null, s)
			var t_mode: int = int(app.get("transparency", BaseMaterial3D.TRANSPARENCY_DISABLED))
			var c_mode: int = int(app.get("cull_mode", BaseMaterial3D.CULL_BACK))
			var key := str(t_mode) + ":" + str(c_mode)
			var surf_shader: Shader = shader_cache.get(key, null)
			if surf_shader == null:
				surf_shader = Shader.new()
				surf_shader.code = _build_crowd_shader_code(t_mode, c_mode)
				shader_cache[key] = surf_shader
			var surf_mat := create_crowd_material(bat_tex, app["tex"], norm_scale, app["color"], surf_shader, t_mode, float(app.get("alpha_cutoff", 0.5)), c_mode)
			if surf_count <= 1:
				node.material_override = surf_mat
			else:
				node.multimesh.mesh.surface_set_material(s, surf_mat)
			mats.append(surf_mat)
	return mats

func create_crowd(asset_id: String, mesh: Mesh, bat_bytes: PackedByteArray, world: AshfoxWorldHandle, width: int = 0, height: int = 0, clips: Dictionary = {}, parent: Node3D = null, capacity: int = 256, material: ShaderMaterial = null) -> CrowdHandle:
	if world == null or world._disposed or not _worlds.has(world):
		push_error("Crowd requires a live owning world")
		return null
	var crowd_meta: Dictionary = _assets_by_id.get(asset_id, {}).get("crowd", {})
	var tex_w: int = width if width != 0 else int(crowd_meta.get("width", 0))
	var tex_h: int = height if height != 0 else int(crowd_meta.get("height", 0))
	var clip_map: Dictionary = clips if not clips.is_empty() else crowd_meta.get("clips", {})
	var norm_scale := _crowd_vec3(crowd_meta.get("normalScale", []), Vector3.ONE)
	var sample := _bat_sample(bat_bytes, tex_w, tex_h, clip_map)
	if sample == null:
		return null
	var bat_tex := sample.texture
	var mm_mesh := mesh.duplicate() as Mesh if mesh != null else null
	var rest_aabb := mm_mesh.get_aabb() if mm_mesh != null else AABB()
	var anim_aabb := _compute_bat_aabb(sample, rest_aabb)
	var cull_margin := 0.0
	if mm_mesh != null:
		if "custom_aabb" in mm_mesh:
			mm_mesh.set("custom_aabb", anim_aabb)
		else:
			var lo := rest_aabb.position - anim_aabb.position
			var hi := (anim_aabb.position + anim_aabb.size) - (rest_aabb.position + rest_aabb.size)
			cull_margin = maxf(0.0, maxf(maxf(lo.x, lo.y), maxf(lo.z, maxf(hi.x, maxf(hi.y, hi.z)))))
	var mm := MultiMesh.new()
	mm.transform_format = MultiMesh.TRANSFORM_3D
	mm.use_custom_data = true
	mm.use_colors = true
	mm.mesh = mm_mesh
	mm.instance_count = maxi(0, capacity)
	mm.visible_instance_count = 0
	var node := MultiMeshInstance3D.new()
	node.name = asset_id + "_crowd"
	node.extra_cull_margin = cull_margin
	node.multimesh = mm
	var mats := _crowd_materials(node, mesh, bat_tex, norm_scale, material)
	(parent if parent != null else self).add_child(node)
	var primary_mat: ShaderMaterial = mats[0] if not mats.is_empty() else null
	var handle := CrowdHandle.new(node, primary_mat, mats, bat_tex, clip_map)
	_crowds.append(handle)
	world.bind_crowd(handle)
	return handle

class CrowdHandle:
	extends RefCounted
	var node: MultiMeshInstance3D = null
	var material: ShaderMaterial = null
	var materials: Array = []
	var bat_texture: Texture2D = null
	var clips: Dictionary = {}
	var count: int = 0
	var _time: float = 0.0
	var _default_clip: String = ""
	var world: AshfoxWorldHandle = null
	var _transforms: Array[Transform3D] = []
	var _states: Array[Color] = []
	var _clip_params: Array[Color] = []

	func _init(target: MultiMeshInstance3D, mat: ShaderMaterial, mat_list: Array, tex: Texture2D, clip_map: Dictionary) -> void:
		node = target
		material = mat
		materials = mat_list
		bat_texture = tex
		clips = clip_map.duplicate(true)
		var keys := clips.keys()
		keys.sort()
		if not keys.is_empty():
			_default_clip = str(keys[0])

	func capacity() -> int:
		return node.multimesh.instance_count if is_instance_valid(node) else 0

	func add(xform: Transform3D, clip_name: String = "") -> int:
		if count >= capacity():
			return -1
		var idx := count
		_transforms.append(xform)
		_states.append(Color(_time, 1.0, 1.0, 1.0))
		_clip_params.append(Color(0,0,0,0))
		node.multimesh.set_instance_transform(idx, xform)
		node.multimesh.set_instance_color(idx, _states[idx])
		count += 1
		node.multimesh.visible_instance_count = count
		var chosen := clip_name if not clip_name.is_empty() else _default_clip
		if not chosen.is_empty():
			play(idx, chosen)
		return idx

	func set_transform(index: int, xform: Transform3D) -> void:
		if index >= 0 and index < count:
			_transforms[index] = xform
			node.multimesh.set_instance_transform(index, xform)

	func set_instance_wet_exposure(index: int, exposure: float) -> void:
		if index < 0 or index >= count or not is_instance_valid(node):
			return
		var cur := _states[index]
		_states[index] = Color(cur.r, cur.g, clampf(exposure, 0.0, 1.0), cur.a)
		node.multimesh.set_instance_color(index, _states[index])

	func get_instance_wet_exposure(index: int) -> float:
		return _states[index].b

	func sync_wet_exposure(query_fn: Callable) -> void:
		if not is_instance_valid(node) or node.multimesh == null:
			return
		for i in range(count):
			var xf := _transforms[i]
			var exp: float = float(query_fn.call(node.to_global(xf.origin) + Vector3(0.0, 0.9, 0.0)))
			set_instance_wet_exposure(i, exp)

	func play(index: int, clip_name: String, loop_override: Variant = null, phase: float = 0.0, speed: float = 1.0) -> bool:
		if index < 0 or index >= count or not clips.has(clip_name):
			return false
		var c: Dictionary = clips[clip_name]
		var is_loop: bool = bool(loop_override) if loop_override != null else str(c.get("loop", "loop")) == "loop"
		_clip_params[index] = Color(float(c.get("startRow", 0)), float(c.get("frameCount", 1)), float(c.get("durationSeconds", 1.0)), 1.0 if is_loop else 0.0)
		node.multimesh.set_instance_custom_data(index, _clip_params[index])
		var prev := _states[index]
		_states[index] = Color(_time - phase, speed, prev.b, 1.0)
		node.multimesh.set_instance_color(index, _states[index])
		return true

	func remove(index: int) -> int:
		if index < 0 or index >= count:
			return -1
		var last := count - 1
		if index != last:
			_transforms[index] = _transforms[last]
			_clip_params[index] = _clip_params[last]
			_states[index] = _states[last]
			node.multimesh.set_instance_transform(index, _transforms[index])
			node.multimesh.set_instance_custom_data(index, _clip_params[index])
			node.multimesh.set_instance_color(index, _states[index])
		_transforms.pop_back()
		_clip_params.pop_back()
		_states.pop_back()
		count = last
		node.multimesh.visible_instance_count = count
		return last

	func update(dt: float) -> void:
		if dt > 0.0:
			_time += dt
		AshfoxRuntime._push_crowd_time(materials, _time)

	func dispose() -> void:
		if world != null:
			world.unbind_crowd(self)
		if is_instance_valid(node):
			node.queue_free()
		node = null
		material = null
		materials.clear()
		bat_texture = null
		_transforms.clear()
		_clip_params.clear()
		_states.clear()
		count = 0
