	static func _set_particle_param(mat: ShaderMaterial, param: StringName, value: Variant) -> void:
		mat.set_shader_parameter(param, value)
