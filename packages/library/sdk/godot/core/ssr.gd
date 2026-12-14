# The pass order also determines the stage numbers in the compute shader.
class SsrPlan:
	var sizes: Array[Vector2i] = []
	var atlas: Vector2i = Vector2i.ZERO
	var trace: Vector2i
	var top: int
	var iterations: int
	var refine: int

	func _init(size: Vector2i, tier: Dictionary) -> void:
		var extent: Vector2i = size
		for level in range(tier.ssrHizLevels):
			extent = (extent + Vector2i.ONE) / 2
			sizes.append(extent)
			atlas.x = maxi(atlas.x, extent.x)
			atlas.y += extent.y
			if extent == Vector2i.ONE:
				break
		top = sizes.size() - 1
		iterations = tier.ssrMaxIterations
		refine = tier.ssrRefineSteps
		trace = Vector2i(maxi(1, int(size.x * tier.ssrScale)), maxi(1, int(size.y * tier.ssrScale)))
		sizes.append(trace)
		sizes.append(size)

	const STAGE_OFFSET := 80

	static func set_stage(params: PackedByteArray, stage: int) -> void:
		params.encode_s32(STAGE_OFFSET, stage)

	func _write_row(bytes: PackedByteArray, offset: int, row: Vector3, w: float) -> void:
		bytes.encode_float(offset, row.x)
		bytes.encode_float(offset + 4, row.y)
		bytes.encode_float(offset + 8, row.z)
		bytes.encode_float(offset + 12, w)

	func _columns(projection: Projection, size: int) -> PackedByteArray:
		var bytes := PackedByteArray()
		bytes.resize(size)
		for axis in range(4):
			var col: Vector4 = projection[axis]
			for component in range(4):
				bytes.encode_float(axis * 16 + component * 4, col[component])
		return bytes

	func inverse_projection(projection: Projection) -> PackedByteArray:
		return _columns(projection.inverse(), 64)

	func parameters(projection: Projection, up: Vector3) -> PackedByteArray:
		var bytes := _columns(projection, STAGE_OFFSET + 16)
		_write_row(bytes, 64, up, 0.0)
		set_stage(bytes, 0)
		bytes.encode_s32(STAGE_OFFSET + 4, top)
		bytes.encode_s32(STAGE_OFFSET + 8, iterations)
		bytes.encode_s32(STAGE_OFFSET + 12, refine)
		return bytes

	# Match the 128-byte Camera block for each eye, including the translated view.
	func receiver_camera(projection: Projection, camera: Transform3D, clock: Vector3) -> PackedByteArray:
		var view: Transform3D = camera.affine_inverse()
		var rows: Basis = view.basis.transposed()
		var bytes := _columns(projection, 128)
		for axis in range(3):
			_write_row(bytes, 64 + axis * 16, rows[axis], view.origin[axis])
		_write_row(bytes, 112, clock, 0.0)
		return bytes

# Immutable snapshots cross the render thread. Only changed geometry needs uploading.
class WaterSurface:
	const OPENINGS := 12
	const ZONES_XZ := OPENINGS + 4 * ASHFOX_SUB_MAX_OPENINGS
	const ZONES_Y := ZONES_XZ + 4 * ASHFOX_SUB_MAX_ZONES
	const DATA := ZONES_Y + 4 * ASHFOX_SUB_MAX_ZONES
	const STRIDE := 16

	var geometry: PackedByteArray
	var count: int
	var ripple: Texture2D
	var transform: Transform3D
	var material: ShaderMaterial
	var mesh: Mesh

	func _init(source: MeshInstance3D, surface: int, sm: ShaderMaterial) -> void:
		transform = source.global_transform
		material = sm
		mesh = source.mesh
		var arrays: Array = mesh.surface_get_arrays(surface)
		if arrays.size() < Mesh.ARRAY_MAX:
			return
		for slot in [Mesh.ARRAY_VERTEX, Mesh.ARRAY_CUSTOM1, Mesh.ARRAY_CUSTOM2, Mesh.ARRAY_NORMAL]:
			if arrays[slot] == null:
				return
		var vertices: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
		var indices: PackedInt32Array = arrays[Mesh.ARRAY_INDEX] if arrays[Mesh.ARRAY_INDEX] != null else PackedInt32Array()
		count = indices.size() if not indices.is_empty() else vertices.size()
		if _water_float("uHasRippleMap", 0.0) > 0.5:
			ripple = sm.get_shader_parameter("ripple_map") as Texture2D
		var values := PackedFloat32Array()
		values.resize(DATA + count + (STRIDE + 1) * vertices.size())
		values[0] = _water_float("flow_speed", ASHFOX_WATER_FLOW_SPEED)
		values[1] = _water_float("wave_height", ASHFOX_WATER_WAVE_HEIGHT)
		values[2] = _water_float("uChoppiness", ASHFOX_WATER_CHOPPINESS)
		values[3] = _water_float("toksvig_m", ASHFOX_WATER_TOKSVIG_DIST_M)
		values[4] = _water_float("ggx_roughness", ASHFOX_WATER_ROUGHNESS)
		values[5] = float(ripple != null)
		values[6] = count
		values[7] = count + STRIDE * vertices.size()
		_write_sky(values)
		for i in range(count):
			values[DATA + i] = indices[i] if not indices.is_empty() else i
		_write_vertices(values, arrays, vertices)
		geometry = values.to_byte_array()

	func _water_float(uniform_name: String, fallback: float) -> float:
		var value: Variant = material.get_shader_parameter(uniform_name)
		if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
			return fallback
		return float(value) if is_finite(value) else fallback

	func _bound_count(bounds: Variant, requested: int, capacity: int) -> int:
		if not (bounds is Array or bounds is PackedVector4Array):
			return 0
		var used := clampi(requested, 0, mini(capacity, bounds.size()))
		for i in range(used):
			if not (bounds[i] is Vector4):
				return i
		return used

	func _write_sky(values: PackedFloat32Array) -> void:
		var openings: Variant = material.get_shader_parameter("sub_openings")
		var xz: Variant = material.get_shader_parameter("sub_zones_xz")
		var y: Variant = material.get_shader_parameter("sub_zones_y")
		var oc := _bound_count(openings, int(_water_float("sub_opening_count", 0.0)), ASHFOX_SUB_MAX_OPENINGS)
		var zc := _bound_count(xz, int(_water_float("sub_zone_count", 0.0)), ASHFOX_SUB_MAX_ZONES)
		zc = _bound_count(y, zc, ASHFOX_SUB_MAX_ZONES)
		for i in range(10, DATA):
			values[i] = 0.0
		values[8] = oc
		values[9] = zc
		_write_bounds(values, OPENINGS, openings, oc)
		_write_bounds(values, ZONES_XZ, xz, zc)
		_write_bounds(values, ZONES_Y, y, zc)

	func _write_bounds(values: PackedFloat32Array, offset: int, bounds: Variant, used: int) -> void:
		for i in range(used):
			var item: Vector4 = bounds[i]
			for k in range(4):
				values[offset + i * 4 + k] = item[k]

	func _write_vertices(values: PackedFloat32Array, arrays: Array, vertices: PackedVector3Array) -> void:
		var normals: PackedVector3Array = arrays[Mesh.ARRAY_NORMAL]
		var waves: PackedFloat32Array = arrays[Mesh.ARRAY_CUSTOM1]
		var motion: PackedFloat32Array = arrays[Mesh.ARRAY_CUSTOM2]
		var uvs: Variant = arrays[Mesh.ARRAY_TEX_UV]
		var exposure: Variant = arrays[Mesh.ARRAY_CUSTOM0]
		var basis: Basis = transform.basis.inverse().transposed()
		var start := DATA + count
		var sky := start + STRIDE * vertices.size()
		for i in range(vertices.size()):
			var pos: Vector3 = transform * vertices[i]
			var n: Vector3 = (basis * normals[i]).normalized()
			var uv: Vector2 = uvs[i] if uvs != null else Vector2.ZERO
			var offset := start + STRIDE * i
			values[offset] = pos.x
			values[offset + 1] = pos.y
			values[offset + 2] = pos.z
			values[offset + 3] = uv.x
			values[offset + 4] = n.x
			values[offset + 5] = n.y
			values[offset + 6] = n.z
			values[offset + 7] = uv.y
			for k in range(4):
				values[offset + 8 + k] = waves[i * 4 + k]
				values[offset + 12 + k] = motion[i * 4 + k]
			values[sky + i] = exposure[i] if exposure != null else -1.0
