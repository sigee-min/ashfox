	static func build_terrain_texture_array(atlas_tex: Texture2D, cols: int, rows: int, tile_px: int, layer_count: int) -> Texture2DArray:
		if atlas_tex == null or cols <= 0 or tile_px <= 0 or rows <= 0 or layer_count <= 0 or layer_count > 255:
			return null
		if cols * rows < layer_count or cols * tile_px != atlas_tex.get_width() or rows * tile_px != atlas_tex.get_height():
			return null
		var src := atlas_tex.get_image()
		if src == null:
			return null
		src.decompress()
		var slices: Array[Image] = []
		for l in range(layer_count):
			var x0 := (l % cols) * tile_px
			var y0 := int(l / cols) * tile_px
			var tile := Image.create(tile_px, tile_px, true, src.get_format())
			tile.blit_rect(src, Rect2i(x0, y0, tile_px, tile_px), Vector2i.ZERO)
			tile.generate_mipmaps()
			slices.append(tile)
		var arr := Texture2DArray.new()
		arr.create_from_images(slices)
		return arr

	func _apply_terrain_arr_to_mat(sm: ShaderMaterial) -> void:
		_bind_surface_layers(sm, _terrain_atlas)
		sm.set_shader_parameter("base_arr", _shared_base_arr)
		sm.set_shader_parameter("ormh_arr", _shared_ormh_arr)
		sm.set_shader_parameter("norm_arr", _shared_norm_arr)
		sm.set_shader_parameter("uv_scale", _terrain_uv_scale)
		sm.set_shader_parameter("pom_depth_m", terrain_relief_depths_m)
		sm.set_shader_parameter("pom_steps", _tier.pomSteps)
		sm.set_shader_parameter("pom_shadow_steps", _tier.pomShadowSteps)

	func _surface_quality(sm: ShaderMaterial) -> void:
		sm.set_shader_parameter("surfaceGates", Vector4(float(_tier.surfaceBevel),float(_tier.surfaceBorders),float(_tier.surfaceWeathering),float(_tier.surfaceVariation)))
		sm.set_shader_parameter("surfaceQuality", Vector2(_tier.surfaceDetailFadeM, float(_tier.surfaceClearcoat)))

	func _upload_surface_layers(sm: ShaderMaterial, data: PackedVector4Array, bounds: PackedVector4Array, count: int) -> void:
		sm.set_shader_parameter("surfaceLayers", data)
		if not bounds.is_empty():
			sm.set_shader_parameter("surfaceRects", bounds)
		sm.set_shader_parameter("surfaceCount", float(count))
		_surface_quality(sm)
