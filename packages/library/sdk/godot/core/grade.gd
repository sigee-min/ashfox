# Plan one full-resolution grade even when bloom is disabled. Positive passes
# downsample HDR, negative passes accumulate it, and zero applies the display grade.
class GradePlan:
	class Pass:
		var src: int
		var dst: int
		var constants: PackedByteArray
		var groups: Vector2i

		func _init(source: int, destination: int, values: PackedFloat32Array, size: Vector2i) -> void:
			src = source
			dst = destination
			constants = values.to_byte_array()
			groups = Vector2i(ceili(size.x / 8.0), ceili(size.y / 8.0))

	var sizes: Array[Vector2i] = []
	var passes: Array[Pass] = []

	func _init(size: Vector2i, parameters: PackedByteArray) -> void:
		sizes.append(size)
		var values: PackedFloat32Array = parameters.to_float32_array()
		var levels: int = int(values[11]) if values[10] > 0 else 0
		for level in levels:
			size = Vector2i(Vector2(size) * 0.5).max(Vector2i.ONE)
			sizes.append(size)
		values[10] = values[10] / levels if levels > 0 else 0.0
		for step: int in maxi(1, 2 * levels):
			var down: bool = step < levels
			var dst: int = step + 1 if down else 2 * levels - step - 1
			dst = maxi(dst, 0)
			var src: int = dst - 1 if down else mini(dst + 1, levels)
			values[11] = dst if down else -dst
			passes.append(Pass.new(src, dst, values, sizes[dst]))
