extends SceneTree

func _initialize():
	run.call_deferred()

func stream(values):
	return PackedFloat32Array(values + values + values)

func vector(values):
	return Vector3(values[0], values[1], values[2])

func sample_mesh(sample, transform):
	var local = transform.affine_inverse() * vector(sample.origin)
	var arrays = []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = PackedVector3Array([local, local, local])
	arrays[Mesh.ARRAY_NORMAL] = PackedVector3Array([Vector3.UP, Vector3.UP, Vector3.UP])
	arrays[Mesh.ARRAY_CUSTOM1] = stream(sample.wave)
	arrays[Mesh.ARRAY_CUSTOM2] = stream(sample.motion)
	var flags = Mesh.ARRAY_CUSTOM_RGBA_FLOAT << Mesh.ARRAY_FORMAT_CUSTOM1_SHIFT
	flags |= Mesh.ARRAY_CUSTOM_RGBA_FLOAT << Mesh.ARRAY_FORMAT_CUSTOM2_SHIFT
	var mesh = ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays, [], {}, flags)
	return mesh

func check_sample(instance, material, sample, control = false):
	instance.mesh = sample_mesh(sample, instance.transform)
	material.set_shader_parameter("water_time", sample.time)
	material.set_shader_parameter("expected_position", vector(sample.position))
	material.set_shader_parameter("expected_normal", vector(sample.normal) + (Vector3.RIGHT if control else Vector3.ZERO))
	await RenderingServer.frame_post_draw
	var image = root.get_texture().get_image()
	var color = image.get_pixel(image.get_width() >> 1, image.get_height() >> 1)
	if control:
		return color.b > 0.8 and color.r < 0.1 and color.g < 0.1
	return color.g > 0.8 and color.r < 0.1 and color.b < 0.1

func run():
	var samples = JSON.parse_string(FileAccess.get_file_as_string("res://vectors.json")).samples
	var material = ShaderMaterial.new()
	material.shader = load("res://ashfox_world_water.gdshader")
	if samples.is_empty() or not material.shader or material.shader.get_shader_uniform_list().is_empty():
		push_error("Water shader import or vector load failed")
		quit(1)
		return
	var camera = Camera3D.new()
	root.add_child(camera)
	camera.current = true
	var instance = MeshInstance3D.new()
	instance.material_override = material
	instance.custom_aabb = AABB(Vector3.ONE * -128, Vector3.ONE * 256)
	instance.mesh = PlaneMesh.new()
	instance.position = Vector3(0, -0.5, -3)
	root.add_child(instance)
	await RenderingServer.frame_post_draw
	material.shader = load("res://probe.gdshader")
	for angle in [90.0, -37.0]:
		var basis = Basis(Vector3.UP, deg_to_rad(angle)) * Basis.from_scale(Vector3(2, 3, 4))
		instance.transform = Transform3D(basis, Vector3(8, -3, 6))
		if not await check_sample(instance, material, samples[0], true):
			push_error("Water normal negative control failed")
			quit(1)
			return
		for sample in samples:
			if not await check_sample(instance, material, sample):
				push_error("Water mismatch %s at %s s" % [sample.label, sample.time])
				quit(1)
				return
	FileAccess.open("res://passed", FileAccess.WRITE).store_string("ok")
	quit(0)
