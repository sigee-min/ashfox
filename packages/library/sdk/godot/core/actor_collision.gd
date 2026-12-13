func _attach_colliders(colliders: Dictionary) -> void:
	var list: Array = colliders.get("colliders", [])
	if not list.is_empty():
		var body := StaticBody3D.new()
		body.name = "AshfoxColliders"
		add_child(body)
		for item in list:
			var shape_node := CollisionShape3D.new()
			shape_node.position = _vec3(item.get("center", []), Vector3.ZERO)
			shape_node.shape = _cached_shape(str(item.get("shape", "box")), item, Vector3.ONE)
			body.add_child(shape_node)
	_attach_hitzones(colliders.get("hitzones", []))

# Each hitzone is a monitorable Area3D under its GLB hitzone_ node, so it follows the bone.
# Ray queries need collide_with_areas = true.
func _attach_hitzones(hitzones: Array) -> void:
	_hitzone_by_collider.clear()
	for hz in hitzones:
		var hz_id: String = str(hz.get("id", ""))
		var node := find_child("hitzone_" + hz_id, true, false)
		if not (node is Node3D):
			_report_missing_node("hitzone_" + hz_id)
			continue
		var area := Area3D.new()
		area.name = "AshfoxHitZone"
		area.monitoring = false
		area.monitorable = true
		area.set_meta("ashfox_hitzone", hz)
		var shape_node := CollisionShape3D.new()
		shape_node.shape = _cached_shape(str(hz.get("shape", "box")), hz, Vector3(0.5, 0.5, 0.5))
		shape_node.set_meta("ashfox_hitzone", hz)
		area.add_child(shape_node)
		node.add_child(area)
		_hitzone_by_collider[area] = hz
		_hitzone_by_collider[shape_node] = hz
		_hitzone_by_collider[hz_id] = hz

static func _vec3(value: Variant, fallback: Vector3) -> Vector3:
	if value is Array and value.size() == 3:
		return Vector3(float(value[0]), float(value[1]), float(value[2]))
	return fallback

# Shape resources are shared across actors, keyed by kind and dimensions.
static func _cached_shape(kind: String, item: Dictionary, default_size: Vector3) -> Shape3D:
	var radius: float = float(item.get("radius", 0.25))
	var height: float = float(item.get("height", 1.0))
	var size := _vec3(item.get("size", []), default_size)
	var key: String = "box:%s" % [size]
	if kind == "sphere":
		key = "sphere:%s" % [radius]
	elif kind == "capsule":
		key = "capsule:%s:%s" % [radius, height]
	if _shape_cache.has(key):
		return _shape_cache[key]
	var shape: Shape3D = null
	if kind == "sphere":
		var sp := SphereShape3D.new()
		sp.radius = radius
		shape = sp
	elif kind == "capsule":
		var cap := CapsuleShape3D.new()
		cap.radius = radius
		cap.height = height
		shape = cap
	else:
		var box := BoxShape3D.new()
		box.size = size
		shape = box
	_shape_cache[key] = shape
	return shape
