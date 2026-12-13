# Run in a loaded showcase scene after streaming has settled. The scene owns the update loop.
extends RefCounted

const WARMUP := 120
const SAMPLES := 600
const MIN_HIGH_FPS := 60.0

static func capture(world, camera: Camera3D, tier: String, view: String, directory: String) -> bool:
	if DisplayServer.get_name() == "headless" or RenderingServer.get_rendering_device() == null:
		push_error("Ambient acceptance requires a rendering device and a visible viewport")
		return false
	if not camera.is_current() or world.quality_budget() != AshfoxRuntime.LOOK_QUALITY_TIERS[tier]:
		return false
	var budget: Dictionary = world.quality_budget()
	for frame in range(WARMUP):
		await RenderingServer.frame_post_draw
	var first: Dictionary = world.ambient_stats()
	if first.is_empty() or not first.has("particles"):
		return false
	var peak := 0
	var calls := 0
	var start := Time.get_ticks_usec()
	for frame in range(SAMPLES):
		await RenderingServer.frame_post_draw
		var stats: Dictionary = world.ambient_stats()
		if stats.particles > budget.ambientParticlesMax or stats.drawCalls > budget.ambientDrawCallsMax:
			push_error("Exceeded particle budget " + JSON.stringify(stats))
			return false
		if stats.precipitation + stats.splashes > budget.weatherParticlesMax:
			return false
		peak = maxi(peak, stats.particles)
		calls = maxi(calls, stats.drawCalls)
	var fps := SAMPLES * 1000000.0 / float(Time.get_ticks_usec() - start)
	var last: Dictionary = world.ambient_stats()
	var integrated: bool = last.volumeDispatches > first.volumeDispatches
	if view == "B4" and integrated != (budget.volumetricScale > 0):
		return false
	if view == "B5" and last.precipitation == 0:
		return false
	if view != "B4" and peak == 0:
		return false
	var path := directory.path_join(str(world.manifest.id) + "_" + tier + "_" + view)
	var image := camera.get_viewport().get_texture().get_image()
	if image == null or image.save_png(path + ".png") != OK:
		return false
	var file := FileAccess.open(path + ".json", FileAccess.WRITE)
	if file == null:
		return false
	var result := {"frames":SAMPLES, "fps":fps, "peakParticles":peak, "peakDraws":calls,
		"last":last, "camera":camera.global_transform, "size":image.get_size(), "stage":world.active_time_stage,
		"weather":world.active_weather, "device":RenderingServer.get_video_adapter_name()}
	file.store_string(JSON.stringify(result))
	file.close()
	return tier != "high" or fps >= MIN_HIGH_FPS
