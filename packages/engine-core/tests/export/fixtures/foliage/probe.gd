extends SceneTree

const WORLD := "res://.world/"
const CHUNK := WORLD + "chunks/c_0_0"
var seen := {}

func _initialize() -> void:
	call_deferred("_run")

func _run() -> void:
	if not check_chunk():
		push_error("Foliage GLB import or binding failed")
		quit(1)
		return
	var marker := FileAccess.open(WORLD + "passed", FileAccess.WRITE)
	marker.store_string("ok")
	marker.close()
	quit(0)

func check_chunk() -> bool:
	var runtime := AshfoxRuntime.new()
	root.add_child(runtime)
	var world := runtime.load_world(WORLD + "foliage.world.json")
	var document := GLTFDocument.new()
	var state := GLTFState.new()
	var bytes := FileAccess.get_file_as_bytes(CHUNK + ".glb")
	if world == null or document.append_from_buffer(bytes, WORLD + "chunks/", state) != OK:
		return false
	var chunk := document.generate_scene(state) as Node3D
	if chunk == null:
		return false
	world.register_chunk(0, 0, chunk, FileAccess.get_file_as_bytes(CHUNK + ".nav.bin"),
		FileAccess.get_file_as_bytes(CHUNK + ".height.bin"), PackedByteArray(), bytes)
	for node in chunk.find_children("*", "MeshInstance3D", true, false):
		var mesh := node as MeshInstance3D
		if mesh.mesh == null:
			continue
		for surface in range(mesh.mesh.get_surface_count()):
			if not check_binding(mesh, surface):
				return false
	return seen.has("world_flora_mask") and seen.has("world_leaf_block")

func check_binding(mesh: MeshInstance3D, surface: int) -> bool:
	var source := mesh.mesh.surface_get_material(surface)
	if source == null or source.resource_name not in ["world_flora_mask", "world_leaf_block"]:
		return true
	var ground := source.resource_name == "world_flora_mask"
	var mat := mesh.get_active_material(surface) as ShaderMaterial
	if mat == null or mat.shader == null or mesh.cast_shadow != GeometryInstance3D.SHADOW_CASTING_SETTING_OFF:
		return false
	var expected := AshfoxRuntime.ASHFOX_WORLD_FLORA_SHADER
	if not ground:
		expected = expected.replace("cull_disabled", "cull_back")
	if mat.shader.code != expected or mat.get_shader_parameter("alpha_cut") != 0.5:
		return false
	if not is_equal_approx(mat.get_shader_parameter("flora_freq"), 1.45 if ground else 1.15):
		return false
	var texture := mat.get_shader_parameter("albedo_tex") as Texture2D
	if texture == null or texture != (source as BaseMaterial3D).albedo_texture:
		return false
	var image := texture.get_image()
	var raw := FileAccess.get_file_as_bytes(WORLD + ("flora.rgba" if ground else "leaf.rgba"))
	if image == null or image.get_mipmap_count() < 4 or image.get_format() != Image.FORMAT_RGBA8:
		return false
	var pixels := image.get_data()
	if raw.size() != image.get_width() * image.get_height() * 4 or pixels.slice(0, raw.size()) != raw:
		return false
	for level in range(5):
		if not check_level(image, pixels, raw, level):
			push_error(source.resource_name + " coverage mismatch at mip " + str(level))
			return false
	seen[source.resource_name] = true
	return true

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
