	var _lock: Mutex = Mutex.new()
	var _params: PackedFloat32Array = PackedFloat32Array()
	var _pending_generation: int = 0
	var _configured_generation: int = 0

	func reset_history() -> void:
		_lock.lock()
		_pending_generation += 1
		_lock.unlock()

	static func _history_reset(view: Dictionary, generation: int) -> float:
		var reset := float(view.generation != generation)
		view.generation = generation
		return reset

	func configure(intent: Dictionary, tier: Dictionary, uv: Vector2, dt: float, camera: Camera3D) -> void:
		var e: Dictionary = intent.exposure
		var scale: float = tier.dofScale if intent.maxCocPx > 0 else 0.0
		_lock.lock()
		_params = PackedFloat32Array([
			0, dt, 0, float(e.mode == "auto"),
			e.targetEv, e.minEv, e.maxEv, float(e.metering == "center_weighted"),
			e.brightenEvPerSec, e.darkenEvPerSec, tier.exposureMeterScale, scale,
			tier.dofTaps, intent.maxCocPx, intent.aperture, intent.distance,
			uv.x, uv.y, 0, 0, camera.near, camera.far, 0, 0
		])
		_configured_generation = _pending_generation
		_lock.unlock()
