# The pass order also determines the stage numbers in the compute shader.
class SsrPlan:
	var sizes: Array[Vector2i] = []
	var atlas := Vector2i.ZERO
	var trace: Vector2i
	var top: int
	var iterations: int
	var refine: int

	func _init(size: Vector2i, tier: Dictionary) -> void:
		var extent := size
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

	func parameters(projection: Projection, up: Vector3) -> PackedByteArray:
		var values := PackedFloat32Array()
		for col in [projection.x, projection.y, projection.z, projection.w]:
			values.append_array(PackedFloat32Array([col.x, col.y, col.z, col.w]))
		values.append_array(PackedFloat32Array([up.x, up.y, up.z, 0]))
		var bytes := values.to_byte_array()
		bytes.append_array(PackedInt32Array([0, top, iterations, refine]).to_byte_array())
		return bytes
