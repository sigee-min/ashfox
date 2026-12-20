	func _bind_lighting(sun: Dictionary) -> void:
		if _sun_light != null:
			_sun_light.light_color = sun.color
			_sun_light.light_energy = sun.energy
			var up := Vector3.FORWARD if absf(sun.direction.y) > 0.999 else Vector3.UP
			_sun_light.look_at_from_position(sun.direction * WORLD_ATMO_TUNING.skyRadius, Vector3.ZERO, up)

	func _bind_lit_surface(mi: MeshInstance3D, surface: int, role: String, mat: Material, owned: Dictionary) -> void:
		var atlas: Dictionary = mi.mesh.surface_tables.get(surface, {}) if mi.mesh is AshfoxWorldBatch.SurfaceMesh else {}
		if role == "terrain":
			_ensure_terrain_variants()
			if not atlas.is_empty() and _terrain_atlas.is_empty():
				for sm in [_terrain_material, _terrain_mid_material, _terrain_far_material]:
					_bind_surface_layers(sm, atlas)
				_terrain_atlas = atlas
			# The exported UV2 ramp is shared. A horizon or LOD without AO may load first.
			if mat is BaseMaterial3D and mat.ao_texture != null:
				for sm in [_terrain_material, _terrain_mid_material, _terrain_far_material]:
					if sm.get_shader_parameter("ao_lut") == null:
						sm.set_shader_parameter("ao_lut", mat.ao_texture)
			_track_terrain_surface(mi, surface, atlas)
		elif mat is BaseMaterial3D and mi.mesh is ArrayMesh and mi.mesh.surface_get_format(surface) & Mesh.ARRAY_FORMAT_CUSTOM3:
			mi.set_surface_override_material(surface, _baked_surface_material(mat, atlas, owned))
