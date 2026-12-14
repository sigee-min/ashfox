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

	func _columns(projection: Projection) -> PackedFloat32Array:
		var values: PackedFloat32Array = PackedFloat32Array()
		for col in [projection.x, projection.y, projection.z, projection.w]:
			values.append_array(PackedFloat32Array([col.x, col.y, col.z, col.w]))
		return values

	func inverse_projection(projection: Projection) -> PackedByteArray:
		return _columns(projection.inverse()).to_byte_array()

	func parameters(projection: Projection, up: Vector3) -> PackedByteArray:
		var values := _columns(projection)
		values.append_array(PackedFloat32Array([up.x, up.y, up.z, 0]))
		var bytes: PackedByteArray = values.to_byte_array()
		bytes.append_array(PackedInt32Array([0, top, iterations, refine]).to_byte_array())
		return bytes

	# Match the 128-byte Camera block for each eye, including the translated view.
	func receiver_camera(projection: Projection, camera: Transform3D, clock: Vector3) -> PackedByteArray:
		var view: Transform3D = camera.affine_inverse()
		var rows: Basis = view.basis.transposed()
		var values := _columns(projection)
		for axis in range(3):
			var row: Vector3 = rows[axis]
			values.append_array(PackedFloat32Array([row.x, row.y, row.z, view.origin[axis]]))
		values.append_array(PackedFloat32Array([clock.x, clock.y, clock.z, 0.0]))
		return values.to_byte_array()

# Immutable snapshots cross the render thread. Only changed geometry needs uploading.
class WaterSurface:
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
		for slot in [Mesh.ARRAY_CUSTOM1, Mesh.ARRAY_CUSTOM2, Mesh.ARRAY_NORMAL]:
			if arrays[slot] == null:
				return
		var vertices: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
		var indices: PackedInt32Array = arrays[Mesh.ARRAY_INDEX] if arrays[Mesh.ARRAY_INDEX] != null else PackedInt32Array()
		count = indices.size() if not indices.is_empty() else vertices.size()
		if sm.get_shader_parameter("uHasRippleMap") == 1.0:
			ripple = sm.get_shader_parameter("ripple_map") as Texture2D
		var values: PackedFloat32Array = PackedFloat32Array([
			_water_float("flow_speed", ASHFOX_WATER_FLOW_SPEED), _water_float("wave_height", ASHFOX_WATER_WAVE_HEIGHT),
			_water_float("uChoppiness", ASHFOX_WATER_CHOPPINESS), _water_float("toksvig_m", ASHFOX_WATER_TOKSVIG_DIST_M),
			_water_float("ggx_roughness", ASHFOX_WATER_ROUGHNESS),
			float(ripple != null), count, count + 16 * vertices.size()
		])
		_append_sky(values)
		for i in range(count):
			values.append(indices[i] if not indices.is_empty() else i)
		_append_vertices(values, arrays, vertices)
		geometry = values.to_byte_array()

	func _water_float(uniform_name: String, fallback: float) -> float:
		var value: Variant = material.get_shader_parameter(uniform_name)
		return float(value) if value != null else fallback

	func _append_sky(values: PackedFloat32Array) -> void:
		var openings: Variant = material.get_shader_parameter("sub_opening_count")
		var zones: Variant = material.get_shader_parameter("sub_zone_count")
		var oc: int = int(openings) if openings != null else 0
		var zc: int = int(zones) if zones != null else 0
		values.append_array(PackedFloat32Array([oc, zc, 0.0, 0.0]))
		_append_bounds(values, "sub_openings", oc, 32)
		_append_bounds(values, "sub_zones_xz", zc, 16)
		_append_bounds(values, "sub_zones_y", zc, 16)

	func _append_bounds(values: PackedFloat32Array, uniform_name: String, count_used: int, capacity: int) -> void:
		var bounds: Variant = material.get_shader_parameter(uniform_name)
		for i in range(count_used):
			var item: Vector4 = bounds[i]
			values.append_array(PackedFloat32Array([item.x, item.y, item.z, item.w]))
		values.resize(values.size() + 4 * (capacity - count_used))

	func _append_vertices(values: PackedFloat32Array, arrays: Array, vertices: PackedVector3Array) -> void:
		var normals: PackedVector3Array = arrays[Mesh.ARRAY_NORMAL]
		var waves: PackedFloat32Array = arrays[Mesh.ARRAY_CUSTOM1]
		var motion: PackedFloat32Array = arrays[Mesh.ARRAY_CUSTOM2]
		var basis: Basis = transform.basis.inverse().transposed()
		for i in range(vertices.size()):
			var pos: Vector3 = transform * vertices[i]
			var n: Vector3 = (basis * normals[i]).normalized()
			var uv: Vector2 = arrays[Mesh.ARRAY_TEX_UV][i] if arrays[Mesh.ARRAY_TEX_UV] != null else Vector2.ZERO
			values.append_array(PackedFloat32Array([pos.x, pos.y, pos.z, uv.x, n.x, n.y, n.z, uv.y]))
			values.append_array(waves.slice(i * 4, i * 4 + 4))
			values.append_array(motion.slice(i * 4, i * 4 + 4))
		for i in range(vertices.size()):
			values.append(arrays[Mesh.ARRAY_CUSTOM0][i] if arrays[Mesh.ARRAY_CUSTOM0] != null else -1.0)
