extends SceneTree

func _initialize() -> void:
	for id in ["leaf", "flora"]:
		var image := Image.load_from_file("res://Assets/" + id + ".png")
		var raw := FileAccess.get_file_as_bytes("res://" + id + ".rgba")
		if image == null or image.get_data() != raw:
			push_error("Straight RGBA changed on import")
			quit(1)
			return
		if image.generate_mipmaps() != OK or image.get_mipmap_count() < 4:
			push_error("Missing mip chain")
			quit(1)
			return
		var pixels := image.get_data()
		for level in range(5):
			if not check_level(image, pixels, raw, level):
				push_error("Coverage mismatch at mip " + str(level))
				quit(1)
				return
	quit(0)

func check_level(image: Image, pixels: PackedByteArray, raw: PackedByteArray, level: int) -> bool:
	var span := 1 << level
	var size := image.get_width()
	var offset := image.get_mipmap_offset(level)
	for y in range(0, size, span):
		for x in range(0, size, span):
			var total := 0
			for j in range(span):
				for i in range(span):
					total += raw[4 * ((y + j) * size + x + i) + 3]
			if absf(pixels[offset + 3] - float(total) / (span * span)) > level:
				return false
			offset += 4
	return true
