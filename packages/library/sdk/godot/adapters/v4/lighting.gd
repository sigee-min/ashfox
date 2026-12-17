	func _bind_lighting(sun: Dictionary) -> void:
		if _sun_light != null:
			_sun_light.light_color = sun.color
			_sun_light.light_energy = sun.energy
			var up := Vector3.FORWARD if absf(sun.direction.y) > 0.999 else Vector3.UP
			_sun_light.look_at_from_position(sun.direction * WORLD_ATMO_TUNING.skyRadius, Vector3.ZERO, up)

	func _bind_lit_surface(mi: MeshInstance3D, surface: int, role: String, mat: Material, owned: Dictionary) -> void:
		var atlas: Dictionary = mi.mesh.surface_tables.get(surface, {}) if mi.mesh is AshfoxWorldBatch.SurfaceMesh else {}
		if role == "terrain":
			if _terrain_material == null:
				_terrain_material = ShaderMaterial.new()
				_terrain_material.shader = Shader.new()
				_terrain_material.shader.code = ASHFOX_TERRAIN_ARRAY_SHADER
				_track_point_receiver(_terrain_material)
				_track_terrain_arr_mat(_terrain_material)
			if not atlas.is_empty() and _terrain_atlas.is_empty():
				_bind_surface_layers(_terrain_material, atlas)
				_terrain_atlas = atlas
			# The exported UV2 ramp is shared. A horizon or LOD without AO may load first.
			if mat is BaseMaterial3D and mat.ao_texture != null and _terrain_material.get_shader_parameter("ao_lut") == null:
				_terrain_material.set_shader_parameter("ao_lut", mat.ao_texture)
			mi.set_surface_override_material(surface, _terrain_material)
		elif mat is BaseMaterial3D and mi.mesh is ArrayMesh and mi.mesh.surface_get_format(surface) & Mesh.ARRAY_FORMAT_CUSTOM3:
			mi.set_surface_override_material(surface, _baked_surface_material(mat, atlas, owned))
