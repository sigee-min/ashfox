extends SceneTree

var failures := 0

func _initialize() -> void:
	call_deferred("_run")

func _check(condition: bool, message: String) -> void:
	if not condition:
		failures += 1
		push_error("SDK armor regression: " + message)

func _check_slot(host: AshfoxActor, scene: PackedScene, socket: String) -> void:
	var mount := host.get_anchor(socket)
	var valid := {"armor": {"rig": "test.humanoid", "slot": socket}}
	var armor := host.equip(socket, scene, "armor", valid)
	_check(armor != null, "valid armor accepted: " + socket)
	var old := host.equip(socket, scene, "item", {})
	_check(old != null and old != armor, "absent armor accepted: " + socket)
	await process_frame
	_check(not is_instance_valid(armor), "successful replacement retires old armor")
	_check(mount.get_child_count() == 1 and mount.get_child(0) == old, "absent armor occupies mount")
	var malformed: Array = [
		null, {}, "armor", [],
		{"rig": "test.humanoid"}, {"slot": socket},
		{"rig": "", "slot": socket}, {"rig": "test.humanoid", "slot": ""},
		{"rig": 12, "slot": socket}, {"rig": "test.humanoid", "slot": 12},
		{"rig": null, "slot": socket}, {"rig": "test.humanoid", "slot": null},
		{"rig": "other.rig", "slot": socket}, {"rig": "test.humanoid", "slot": "other_slot"},
	]
	for piece in malformed:
		var label := "%s: %s" % [socket, JSON.stringify(piece)]
		var rejected := host.equip(socket, scene, "item", {"armor": piece})
		_check(rejected == null, "reject " + label)
		_check(host._equipped.get(socket) == old, "retain slot occupant " + label)
		await process_frame
		_check(is_instance_valid(old), "retain live old actor " + label)
		_check(mount.get_child_count() == 1 and mount.get_child(0) == old, "no new instance " + label)
	host.equip(socket, null)
	await process_frame
	_check(not is_instance_valid(old) and mount.get_child_count() == 0, "retained occupant can be unequipped")

func _run() -> void:
	var runtime := AshfoxRuntime.new()
	root.add_child(runtime)
	_check(not runtime.load_manifest("res://manifest.json").is_empty(), "load manifest fixture")
	var host := AshfoxActor.new()
	root.add_child(host)
	for socket in ["armor_head", "armor_chest"]:
		var mount := Node3D.new()
		mount.name = "anchor_" + socket
		host.add_child(mount)
	host.setup(runtime, "host", {"rig": {"contract": "test.humanoid"}}, {})
	var piece := Node3D.new()
	var scene := PackedScene.new()
	_check(scene.pack(piece) == OK, "pack equipment fixture")
	piece.free()
	for socket in ["armor_head", "armor_chest"]:
		await _check_slot(host, scene, socket)
	host.free()
	runtime.free()
	if failures == 0:
		print("ASHFOX_NATIVE_ARMOR_OK")
	quit(0 if failures == 0 else 1)
