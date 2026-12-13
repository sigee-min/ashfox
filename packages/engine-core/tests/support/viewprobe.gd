extends SceneTree

const Runtime = preload("res://ashfox_runtime.gd")
const STOPS := [-4, 4, 39, 54, 39]
const EV_LIMIT := 0.25
const COC_LIMIT := 0.10
const RMS_LIMIT_DB := 1.5
var runtime: Runtime = Runtime.new()
var camera: Camera3D = Camera3D.new()
var environment: WorldEnvironment = WorldEnvironment.new()
var world: Runtime.AshfoxWorldHandle
var failed: bool = false
var history: PackedFloat32Array = PackedFloat32Array()
var capture: AudioEffectCapture = AudioEffectCapture.new()
var subject: MeshInstance3D = MeshInstance3D.new()
var wall: MeshInstance3D = MeshInstance3D.new()

func _initialize() -> void:
	_run.call_deferred()

func _plane(node: MeshInstance3D, size: Vector2, z: float, level: float) -> void:
	var quad: QuadMesh = QuadMesh.new()
	quad.size = size
	node.mesh = quad
	var material: ShaderMaterial = ShaderMaterial.new()
	material.shader = Shader.new()
	material.shader.code = "shader_type spatial; render_mode unshaded, fog_disabled; uniform float level; void fragment(){ ALBEDO=vec3(level); }"
	material.set_shader_parameter("level", level)
	node.material_override = material
	camera.add_child(node)
	node.position.z = z

func _compare(value: float, reference: float, limit: float, label: String) -> void:
	print(label, " ", value, " expected ", reference)
	if not is_finite(value) or not is_finite(reference) or absf(value - reference) > limit:
		failed = true

func _read(values: PackedFloat32Array) -> void:
	history = values

func _snapshot(label: String) -> void:
	await RenderingServer.frame_post_draw
	if root.get_texture().get_image().save_png("res://" + label + ".png") != OK:
		failed = true
	history.clear()
	world._camera_effect.read_lens_state(_read)
	for i in range(60):
		await process_frame
		if history.size() == 4:
			return
	push_error("No compositor history")
	quit(1)

func _measure(reference: Array, label: String) -> void:
	var count: int = int(AudioServer.get_mix_rate())
	if capture.get_frames_available() < count or capture.get_discarded_frames() > 0:
		push_error("Incomplete audio capture")
		failed = true
		return
	var samples: PackedVector2Array = capture.get_buffer(capture.get_frames_available())
	var sum: Vector2 = Vector2.ZERO
	for i in range(samples.size() - count, samples.size()):
		sum += samples[i] * samples[i]
	for channel in range(2):
		var rms: float = 0.25 * sqrt(sum[channel] / count) # #1183 listener master gain
		_compare(linear_to_db(rms), linear_to_db(float(reference[channel])), RMS_LIMIT_DB, label + " channel " + str(channel))

func _settle() -> void:
	var start: int = Time.get_ticks_usec()
	var last: int = start
	while Time.get_ticks_usec() - start < 2000000:
		var now: int = Time.get_ticks_usec()
		runtime.update((now - last) / 1000000.0, camera)
		last = now
		await process_frame

func _matches_stops(stops: Array) -> bool:
	if stops.size() != STOPS.size():
		return false
	for i in range(STOPS.size()):
		if typeof(stops[i]) != TYPE_FLOAT and typeof(stops[i]) != TYPE_INT:
			return false
		if stops[i] != STOPS[i]:
			return false
	return true

func _run() -> void:
	var fixture: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://fixture.json"))
	var reference: Variant = JSON.parse_string(FileAccess.get_file_as_string("res://audio.json"))
	if not reference is Dictionary or not reference.get("stops") is Array or not _matches_stops(reference.stops) or reference.table.mix.size() != STOPS.size():
		push_error("Missing #1183 reference from audio.html")
		quit(1)
		return
	root.add_child(runtime)
	root.add_child(camera)
	root.add_child(environment)
	for asset in fixture.assets:
		runtime._assets_by_id[asset.id] = asset
		var bytes: PackedByteArray = Marshalls.base64_to_raw(asset.variants[0].file.get_slice(",", 1))
		runtime.register_audio_stream(asset.id, AudioStreamWAV.load_from_buffer(bytes))
	world = runtime.load_world_from_dict(fixture.manifest)
	if world == null:
		quit(1)
		return
	world.configure_world_atmosphere(null, environment)
	_plane(wall, Vector2(50, 50), -20, 0.72)
	AudioServer.set_bus_volume_db(0, 0.0)
	capture.buffer_length = 4.0
	AudioServer.add_bus_effect(0, capture)
	for i in range(STOPS.size()):
		camera.position.x = STOPS[i]
		wall.material_override.set_shader_parameter("level", fixture.levels[i])
		capture.clear_buffer()
		await _settle()
		var label: String = "stop_" + str(i)
		_measure(reference.table.mix[i], label)
		await _snapshot(label)
		_compare(history[0], fixture.ev[i], EV_LIMIT, label + " EV")
	_plane(subject, Vector2(0.8, 1.2), -4, 0.18)
	world.set_camera(fixture.portrait, subject)
	await _settle()
	await _snapshot("portrait_subject")
	_compare(history[3], fixture.coc, absf(fixture.coc) * COC_LIMIT, "background CoC")
	runtime.dispose()
	quit(1 if failed else 0)
