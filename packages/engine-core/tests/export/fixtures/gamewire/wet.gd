# Native Godot wire-conformance harness.
# Raw GLB byte fixtures live under res://raw/ (with .gdignore, matching npcs/.gdignore) and are
# read as unchanged bytes through FileAccess to verify sidecar parsing, wet UV binding, and byte
# identity with the .NET inputs. Wire conformance does not prove Godot scene/mesh import of
# KHR_mesh_quantization or EXT_meshopt_compression; canonical Godot GLB import is tracked in #2609.
extends SceneTree

var failures := 0

func _initialize() -> void:
	call_deferred("_run")

func check(condition: bool, label: String) -> void:
	if not condition:
		failures += 1
		push_error("native wet binding: " + label)

func sha256_hex(bytes: PackedByteArray) -> String:
	var ctx := HashingContext.new()
	check(ctx.start(HashingContext.HASH_SHA256) == OK, "start sha256")
	check(ctx.update(bytes) == OK, "update sha256")
	return ctx.finish().hex_encode()

func prefab(mat: Material, socket: bool) -> PackedScene:
	var host := Node3D.new()
	var mi := MeshInstance3D.new()
	var box := BoxMesh.new()
	box.material = mat
	mi.mesh = box
	host.add_child(mi)
	mi.owner = host
	if socket:
		var anchor := Node3D.new()
		anchor.name = "anchor_chest"
		host.add_child(anchor)
		anchor.owner = host
	var scene := PackedScene.new()
	check(scene.pack(host) == OK, "packed prefab")
	host.free()
	return scene

func actor_mesh(actor: AshfoxActor) -> MeshInstance3D:
	return actor.get_child(0).get_child(0) as MeshInstance3D

func verify_actor(actor: AshfoxActor, exposure: float, rain: float) -> void:
	var mesh := actor_mesh(actor)
	var mat := mesh.get_active_material(0)
	check(mat is ShaderMaterial, "actor bound actual imported material")
	if mat is ShaderMaterial:
		check(is_equal_approx(float(mat.get_shader_parameter("uAshfoxSurfaceWetness")), rain), "owning-world wetness")
		check(is_equal_approx(float(mesh.get_instance_shader_parameter("entity_sky_exposure")), exposure), "actor/equipment roof exposure")

func verify_pbr(actor: AshfoxActor, original: StandardMaterial3D) -> void:
	var mat := actor_mesh(actor).get_active_material(0) as ShaderMaterial
	check(mat != null, "PBR variant")
	if mat == null:
		return
	var uniforms := mat.shader.get_shader_uniform_list()
	check(uniforms.any(func(u): return u["name"] == "actor_emission_tex"),"actual actor shader compiled with authored PBR uniforms")
	check(mat.get_shader_parameter("albedo_tex") == original.albedo_texture, "authored albedo")
	check(mat.get_shader_parameter("actor_metallic_tex") == original.metallic_texture, "metallic texture")
	check(mat.get_shader_parameter("actor_roughness_tex") == original.roughness_texture, "roughness texture")
	check(mat.get_shader_parameter("actor_emission_tex") == original.emission_texture, "emission texture")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_emission_energy")),1.8),"emission energy")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_alpha_cutoff")),0.32),"authored alpha cutoff")
	check(int(mat.get_shader_parameter("actor_metallic_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_BLUE,"metallic channel")
	check(int(mat.get_shader_parameter("actor_roughness_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_GREEN,"roughness channel")

func verify_orm(actor: AshfoxActor, original: ORMMaterial3D) -> void:
	var mat := actor_mesh(actor).get_active_material(0) as ShaderMaterial
	check(mat != null, "ORM equipment variant")
	if mat == null:
		return
	var pixel := original.orm_texture.get_image().get_pixel(0, 0)
	check(original.metallic == 0.0 and pixel.b > 0.0, "fixture distinguishes ORM blue from inherited metallic")
	check(mat.get_shader_parameter("actor_metallic_tex") == original.orm_texture, "ORM metallic texture")
	check(mat.get_shader_parameter("actor_roughness_tex") == original.orm_texture, "ORM roughness texture")
	check(int(mat.get_shader_parameter("actor_metallic_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_BLUE, "ORM blue channel")
	check(int(mat.get_shader_parameter("actor_roughness_channel")) == BaseMaterial3D.TEXTURE_CHANNEL_GREEN, "ORM green channel")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_metallic")) * pixel.b, pixel.b), "dry ORM metallic uses the blue sample directly")
	check(is_equal_approx(float(mat.get_shader_parameter("actor_roughness")) * pixel.g, pixel.g), "dry ORM roughness uses the green sample directly")

func build_chunk_node(bytes: PackedByteArray) -> Node3D:
	var parsed := AshfoxRuntime.AshfoxWorldBatch._parse_glb_chunks(bytes)
	check(not parsed.is_empty(), "parse compiled chunk GLB")
	var doc: Dictionary = parsed["doc"]
	var gltf_nodes: Array = doc.get("nodes", [])
	var meshes: Array = doc.get("meshes", [])
	var accessors: Array = doc.get("accessors", [])
	var materials: Array = doc.get("materials", [])
	var scenes: Array = doc.get("scenes", [])
	var root_indices: Array = scenes[int(doc.get("scene", 0))].get("nodes", [])
	return _build_glb_node(gltf_nodes, meshes, accessors, materials, int(root_indices[0]))

func _glb_node_transform(gn: Dictionary) -> Transform3D:
	if gn.has("matrix"):
		var m: Array = gn["matrix"]
		if m.size() == 16:
			return Transform3D(
				Basis(
					Vector3(float(m[0]), float(m[1]), float(m[2])),
					Vector3(float(m[4]), float(m[5]), float(m[6])),
					Vector3(float(m[8]), float(m[9]), float(m[10]))
				),
				Vector3(float(m[12]), float(m[13]), float(m[14]))
			)
	var t := Vector3.ZERO
	if gn.has("translation"):
		var tr: Array = gn["translation"]
		t = Vector3(float(tr[0]), float(tr[1]), float(tr[2]))
	var q := Quaternion.IDENTITY
	if gn.has("rotation"):
		var ro: Array = gn["rotation"]
		q = Quaternion(float(ro[0]), float(ro[1]), float(ro[2]), float(ro[3])).normalized()
	var s := Vector3.ONE
	if gn.has("scale"):
		var sc: Array = gn["scale"]
		s = Vector3(float(sc[0]), float(sc[1]), float(sc[2]))
	return Transform3D(Basis(q).scaled_local(s), t)

func _build_glb_node(gltf_nodes: Array, meshes: Array, accessors: Array, materials: Array, idx: int) -> Node3D:
	var gn: Dictionary = gltf_nodes[idx]
	var node: Node3D
	if gn.has("mesh"):
		var mi := MeshInstance3D.new()
		var mesh := ArrayMesh.new()
		var prims: Array = meshes[int(gn["mesh"])].get("primitives", [])
		for s in range(prims.size()):
			var prim: Dictionary = prims[s]
			var attrs: Dictionary = prim.get("attributes", {})
			var n := int(accessors[int(attrs["POSITION"])]["count"])
			var arrays := []
			arrays.resize(Mesh.ARRAY_MAX)
			var verts := PackedVector3Array()
			verts.resize(n)
			var norms := PackedVector3Array()
			norms.resize(n)
			norms.fill(Vector3.UP)
			arrays[Mesh.ARRAY_VERTEX] = verts
			arrays[Mesh.ARRAY_NORMAL] = norms
			if n >= 3:
				arrays[Mesh.ARRAY_INDEX] = PackedInt32Array([0, 1, 2])
			mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
			var mat := StandardMaterial3D.new()
			var mat_idx := int(prim.get("material", -1))
			if mat_idx >= 0 and mat_idx < materials.size():
				mat.resource_name = str(materials[mat_idx].get("name", ""))
			mesh.surface_set_material(s, mat)
		mi.mesh = mesh
		node = mi
	else:
		node = Node3D.new()
	node.name = str(gn.get("name", ""))
	node.transform = _glb_node_transform(gn)
	for ci in gn.get("children", []):
		node.add_child(_build_glb_node(gltf_nodes, meshes, accessors, materials, int(ci)))
	return node

func scatter_expected(pos: Vector3, golden: Array) -> float:
	for p in golden:
		if is_equal_approx(pos.x, float(p["x"])) and is_equal_approx(pos.z, float(p["z"])):
			return float(p["exposure"])
	check(false, "unrecognized exported instance origin")
	return -1.0

func verify_chunk(scope: Node, world: AshfoxRuntime.AshfoxWorldHandle, golden: Array) -> PackedFloat32Array:
	var lod0_sky := PackedFloat32Array()
	for tier in [0, 1, 2]:
		var water := scope.find_child("c_0_1_LOD%d_water" % tier, true, false) as MeshInstance3D
		check(water != null and water.mesh.get_surface_count() == 2, "compiled LOD%d water mesh" % tier)
		if water != null:
			check(water.get_active_material(0) is ShaderMaterial and water.get_active_material(1) is ShaderMaterial, "both water surfaces use native water shader")
			check(is_equal_approx(float(water.get_instance_shader_parameter("has_sky_exposure")), 1.0), "water mask shader enabled")
			var surface0: PackedFloat32Array = water.mesh.surface_get_arrays(0)[Mesh.ARRAY_CUSTOM0]
			check(surface0.size() == water.mesh.surface_get_array_len(0), "water surface 0 vertex count")
			var saw_dry := false
			var saw_wet := false
			for val in surface0:
				if is_equal_approx(val, 0.0):
					saw_dry = true
				elif is_equal_approx(val, 1.0):
					saw_wet = true
			check(saw_dry and saw_wet, "compiled LOD%d water contains both dry and wet roof vertices" % tier)
			if tier == 0:
				lod0_sky = surface0
	var stack: Array = [scope]
	var visited := 0
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		if node is MultiMeshInstance3D:
			var mm: MultiMesh = node.multimesh
			check(mm.use_custom_data, "instanced scatter has runtime exposure buffer")
			check(node.material_override is ShaderMaterial and node.get_instance_shader_parameter("scatter_instance_buffer") == true, "scatter consumes upload buffer in shader")
			var buffer: PackedFloat32Array = node.get_meta("ashfox_scatter_buffer")
			check(buffer.size() == mm.instance_count * 16, "actual upload buffer size")
			for i in range(mm.instance_count):
				var pos: Vector3 = node.to_global(Vector3(buffer[i * 16 + 3], buffer[i * 16 + 7], buffer[i * 16 + 11]))
				var expected := scatter_expected(pos, golden)
				check(is_equal_approx(buffer[i * 16 + 12], expected), "scatter instance roof sample")
				visited += 1
		elif node is MeshInstance3D and world._is_instanced_scatter(node, scope):
			var expected := scatter_expected(node.global_position, golden)
			check(is_equal_approx(float(node.get_instance_shader_parameter("entity_sky_exposure")), expected), "expanded native scatter instance roof sample")
			visited += 1
		for child in node.get_children():
			stack.append(child)
	check(visited == golden.size() * 3, "all three LODs bind all compiled scatter instances")
	return lod0_sky

func verify_mixed_surface_fallback() -> void:
	var mi := MeshInstance3D.new()
	var mesh := ArrayMesh.new()
	for _s in range(2):
		var arrays := []
		arrays.resize(Mesh.ARRAY_MAX)
		arrays[Mesh.ARRAY_VERTEX] = PackedVector3Array([Vector3.ZERO, Vector3.RIGHT, Vector3.UP])
		mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
	mi.mesh = mesh
	var bin := PackedByteArray([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
	var doc := {
		"bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 12}],
		"accessors": [{"bufferView": 0, "byteOffset": 0, "componentType": 5121, "normalized": true, "count": 3, "type": "VEC4"}],
		"meshes": [{"primitives": [{"attributes": {"_SKY_EDGE": 0}}, {"attributes": {}}]}],
	}
	check(AshfoxRuntime.AshfoxWorldBatch._bind_sky_exposure_on_mesh_instance(mi, doc, bin, 0), "mixed surface sky exposure bound")
	check(is_equal_approx(float(mi.get_instance_shader_parameter("has_sky_exposure")), 1.0), "mixed surface enables sky exposure")
	for s in range(2):
		var vals: PackedFloat32Array = mi.mesh.surface_get_arrays(s)[Mesh.ARRAY_CUSTOM0]
		check(vals.size() == 3, "mixed surface vertex count")
		for val in vals:
			check(is_equal_approx(val, 0.0 if s == 0 else -1.0), "mixed surface present/fallback channel")
	mi.free()

func look_glb(look: Dictionary) -> PackedByteArray:
	var doc := {"asset": {"version": "2.0"}, "extras": {"ashfox": {"look": look}}}
	var json := JSON.stringify(doc).to_utf8_buffer()
	while json.size() % 4 != 0:
		json.append(32)
	var bytes := PackedByteArray()
	bytes.resize(20)
	bytes.append_array(json)
	bytes.encode_u32(0, 0x46546C67)
	bytes.encode_u32(4, 2)
	bytes.encode_u32(8, bytes.size())
	bytes.encode_u32(12, json.size())
	bytes.encode_u32(16, 0x4E4F534A)
	return bytes

func verify_grade(runtime: AshfoxRuntime, data: Dictionary, glb: bool, _field: String) -> void:
	var doc: Dictionary = data.manifest.duplicate(true)
	var look: Dictionary = data.look.duplicate(true)
	var world := runtime.load_world_from_dict(doc)
	var sun := DirectionalLight3D.new()
	runtime.add_child(sun)
	world.configure_world_atmosphere(sun)
	if glb:
		check(world.apply_glb_look(look_glb(look)), "standalone GLB look accepted")
	check(sun.light_energy > 0.0, "declared sun light updated without post compositor")
	world.dispose()
	runtime.remove_child(sun)
	sun.free()

func verify_grades(runtime: AshfoxRuntime, data: Dictionary) -> void:
	for glb in [false, true]:
		verify_grade(runtime, data, glb, "")

func night_world(runtime: AshfoxRuntime, data: Dictionary, profile: String, urban: bool) -> AshfoxRuntime.AshfoxWorldHandle:
	var doc: Dictionary = data.manifest.duplicate(true)
	for cm in doc.get("chunks", []):
		cm.erase("giBinPath"); cm.erase("giBrickCount"); cm.erase("voxelGi")
	var state: Dictionary = doc.worldState
	state.atmosphereProfile = profile
	state.urbanStageLighting = urban
	state.timeStages.append({"stage": "night", "sunElevationDeg": -10})
	state.interiorLights = []
	state.subterraneanLights = []
	state.nightLights = [{
		"fixture": "street_lamp", "shadow": true,
		"position": [0, 2, 0], "color": "#ffffff", "intensity": 2, "radius": 8
	}]
	var world := runtime.load_world_from_dict(doc)
	world.set_time_stage("night")
	world.update_point_lights(Vector3.ZERO, 0)
	return world

func stream_scatter(world: AshfoxRuntime.AshfoxWorldHandle) -> Array:
	var chunk := Node3D.new()
	var mat := StandardMaterial3D.new()
	mat.resource_name = "world_scatter"
	var regular := MeshInstance3D.new()
	var box := BoxMesh.new()
	box.material = mat
	regular.mesh = box
	chunk.add_child(regular)
	var instances := MultiMeshInstance3D.new()
	instances.set_meta("ashfox_instanced_scatter", true)
	instances.set_meta("ashfox_instance_transforms", [Transform3D.IDENTITY])
	instances.multimesh = MultiMesh.new()
	instances.multimesh.mesh = box
	chunk.add_child(instances)
	world.register_chunk(0, 1, chunk)
	return [regular.get_active_material(0), instances.material_override]

func check_receivers(world: AshfoxRuntime.AshfoxWorldHandle, materials: Array, ready: bool) -> void:
	for mat in materials:
		check(mat is ShaderMaterial, "scatter shader bound")
		var sources = mat.get_shader_parameter("point_sources")
		var faces = mat.get_shader_parameter("point_faces")
		check(sources != null and (sources[0].w > 0) == ready, "drawn scatter source fade")
		for face in range(6):
			var expected = world._faces[0][face].get_texture() if ready else null
			check(faces != null and faces[face] == expected, "drawn scatter shadow face")

func verify_integer_bins(runtime: AshfoxRuntime, data: Dictionary) -> void:
	for axis in [0, 2]:
		var doc: Dictionary = data.manifest.duplicate(true)
		var positive: Dictionary = {
			"fixture": "street_lamp", "position": [0, 0, 0], "shadow": true,
			"color": "#ffffff", "intensity": 2, "radius": 8
		}
		var negative: Dictionary = positive.duplicate(true)
		positive.position[axis] = 8
		negative.position[axis] = -8
		negative.shadow = "false"
		doc.worldState.nightLights = [positive, negative]
		doc.worldState.interiorLights = []
		doc.worldState.subterraneanLights = []
		var world: AshfoxRuntime.AshfoxWorldHandle = runtime.load_world_from_dict(doc)
		var picked: Array = world._nearby(Vector3.ZERO, Vector3.ZERO, 1.0, 1)
		check(picked.size() == 1 and picked[0].position[axis] == -8, "negative integer bin wins tie")
		var both: Array = world._nearby(Vector3.ZERO, Vector3.ZERO, 1.0, 2)
		var active: Dictionary = AshfoxRuntime.AshfoxWorldHandle._point_activity(both, 1)
		check(active.get(0) == true and active.get(1) == false, "only literal true takes the shadow slot")
		world.dispose()

func verify_points(runtime: AshfoxRuntime, data: Dictionary) -> void:
	var original := night_world(runtime, data, "modern_urban", true)
	var world := night_world(runtime, data, "unknown_harbor", true)
	var rural := night_world(runtime, data, "unknown_harbor", false)
	var energy: float = world._lights[0].light_energy
	check(is_equal_approx(energy, original._lights[0].light_energy), "same resolved lighting for unseen profile")
	check(energy > rural._lights[0].light_energy, "resolved urban policy controls gain")
	original.dispose()
	rural.dispose()
	for frame in range(1, 12):
		world.update_point_lights(Vector3.ZERO, frame)
	var materials := stream_scatter(world)
	check_receivers(world, materials, true)
	for frame in range(12, 15):
		var distant := frame == 13
		world._chunks["0_1"].node.position.x = 100 if distant else 0
		world.update_point_lights(Vector3.ZERO, frame)
		check(world._depth_root.get_child_count() == (0 if distant else 2), "expanded and batched proxies follow reach")
	world.set_time_stage("noon")
	world.update_point_lights(Vector3.ZERO, 15)
	check_receivers(world, materials, false)
	check(world._depth_root.get_child_count() == 0, "idle pool drops proxies")
	world.unload_chunk(0, 1)
	for frame in range(16, 32):
		materials = stream_scatter(world)
		world.update_point_lights(Vector3.ZERO, frame)
		check(world._casters.size() == 2, "both live daytime casters")
		world.unload_chunk(0, 1)
		check(world._casters.is_empty() and world._depth_root.get_child_count() == 0, "daytime unload releases caster")
	materials = stream_scatter(world)
	world.set_time_stage("night")
	for frame in range(32, 44):
		world.update_point_lights(Vector3.ZERO, frame)
	check_receivers(world, materials, true)
	check(world._depth_root.get_child_count() == 2, "night rebuilds only current proxies")
	world.unload_chunk(0, 1)
	check(world._casters.is_empty() and world._depth_root.get_child_count() == 0, "night unload releases proxy immediately")
	world.dispose()

func verify_bat(runtime: AshfoxRuntime, world: AshfoxRuntime.AshfoxWorldHandle) -> void:
	var data := PackedByteArray()
	data.resize(96)
	data.fill(0)
	for off in [0, 10, 20, 48, 58, 68]:
		data.encode_half(off, 1.0)
	data.encode_half(54, 2.0)
	var clips := {"b":{"startRow":1,"frameCount":1},"a":{"startRow":0,"frameCount":1}}
	var rest := AABB(Vector3(-1,-1,-100), Vector3(2,2,200))
	var plain := runtime._bat_sample(data,6,2,clips)
	var expected := AshfoxRuntime._compute_bat_aabb(plain,rest)
	check(expected.size.x == 4.0,"second clip contributes")
	data.encode_half(52, -1.0)
	check(runtime._bat_sample(data,6,2,clips) != null,"motion coefficient is not a directory")
	data.encode_half(52, 0.0)
	var trailer := PackedByteArray()
	trailer.resize(96)
	trailer.fill(0)
	data.append_array(trailer)
	for off in [96,104]:
		data.encode_half(off + 4, 1.0)
	for off in [144,168]:
		data.encode_half(off, 12.0 / 256.0)
		data.encode_half(off + 4, -1.0)
	check(runtime._bat_sample(data,6,4,clips) == null,"reject legacy panel marker")
	for off in [144,168]:
		data.encode_half(off + 4, -float(AshfoxRuntime.AshfoxGameWire.GAME_LIMITS["crowdBatVersion"]))
	var prior := runtime._bat_cache.size()
	for frames in [3,4]:
		var stale := {"a":{"startRow":0,"frameCount":frames}}
		check(runtime.create_crowd("stale",BoxMesh.new(),data,world,6,4,stale) == null,"reject panel rows")
		check(runtime._bat_cache.size() == prior,"stale span never cached")
	var panels := runtime._bat_sample(data,6,4,clips)
	check(AshfoxRuntime._compute_bat_aabb(panels,rest) == expected,"lookup and directory ignored")
	var repeated := runtime._bat_sample(data.duplicate(),6,4,clips)
	check(repeated == panels and repeated.boxes[rest] == expected,"reuse decoded box and texture")
	check(AshfoxRuntime._compute_bat_aabb(repeated,AABB()).size.x == 2.0,"different rest box")
	var shorter := runtime._bat_sample(data,6,4,{"a":clips.a})
	check(AshfoxRuntime._compute_bat_aabb(shorter,rest) == rest,"changed affine range invalidates")
	var before := runtime._bat_cache.size()
	var overlap := {"a":{"startRow":0,"frameCount":2},"b":clips.b}
	check(runtime._bat_sample(data,6,4,overlap) == null,"reject overlapping clips")
	for bad in [[-1,1],[0,0],[0,5],[0.5,1],[1,1],[0,1.5]]:
		var invalid := {"a":{"startRow":bad[0],"frameCount":bad[1]}}
		check(runtime.create_crowd("bad",BoxMesh.new(),data,world,6,4,invalid) == null,"reject invalid range")
	check(runtime._bat_sample(data,8,3,clips) == null and runtime._bat_sample(data,6,3,clips) == null,"reject invalid width or bytes")
	check(runtime._bat_cache.size() == before,"reject before upload")
	data.encode_half(54, 9.0)
	var changed := runtime._bat_sample(data,6,4,clips)
	check(AshfoxRuntime._compute_bat_aabb(changed,rest).size.x == 11.0,"changed bytes invalidate")
	check(AshfoxRuntime._compute_bat_aabb(panels,rest) == expected,"original snapshot retained")

func verify_wetness_nonfinite_rain(runtime: AshfoxRuntime, data: Dictionary) -> void:
	for bad in [NAN, INF, -INF]:
		var omitted := runtime.load_world_from_dict(data["manifest"].duplicate(true))
		var nonfinite := runtime.load_world_from_dict(data["manifest"].duplicate(true))
		check(not omitted.set_weather("rain").is_empty(), "rain preset selected for omitted baseline")
		check(not nonfinite.set_weather("rain").is_empty(), "rain preset selected for non-finite rain")
		check(omitted._wet_target_rain > 0.0 and omitted._drops_target > 0.0, "rain preset sets nonzero wetness and drop targets")
		var omitted_set := omitted.set_wetness({"surfaceWetness": 0.35})
		var nonfinite_set := nonfinite.set_wetness({"rainIntensity": bad, "surfaceWetness": 0.35})
		check(is_equal_approx(float(nonfinite_set["surfaceWetness"]), 0.35), "non-finite rain still applies valid surfaceWetness")
		check(is_equal_approx(float(nonfinite_set["rainIntensity"]), float(omitted_set["rainIntensity"])), "non-finite rain preserves initial rainIntensity")
		check(is_equal_approx(nonfinite._wet_target_rain, omitted._wet_target_rain) and is_equal_approx(nonfinite._drops_target, omitted._drops_target), "non-finite rain preserves pending rain and drop targets")
		var omitted_tick := omitted.update_wetness(2.0)
		var nonfinite_tick := nonfinite.update_wetness(2.0)
		var prev_drops: float = nonfinite._drops
		check(float(nonfinite_tick["rainIntensity"]) > 0.0 and prev_drops > 0.0, "non-finite rain transition advances rainfall and drops")
		check(is_equal_approx(float(nonfinite_tick["rainIntensity"]), float(omitted_tick["rainIntensity"])), "post-tick rainfall matches omitted baseline")
		check(is_equal_approx(float(nonfinite_tick["surfaceWetness"]), float(omitted_tick["surfaceWetness"])), "post-tick surfaceWetness matches omitted baseline")
		check(is_equal_approx(float(nonfinite_tick["puddleCoverage"]), float(omitted_tick["puddleCoverage"])), "post-tick puddleCoverage matches omitted baseline")
		check(is_equal_approx(nonfinite._drops, omitted._drops), "post-tick drops match omitted baseline")
		omitted.set_wetness({"surfaceWetness": 0.5})
		nonfinite.set_wetness({"rainIntensity": bad, "surfaceWetness": 0.5})
		var omitted_mid := omitted.update_wetness(2.0)
		var nonfinite_mid := nonfinite.update_wetness(2.0)
		check(float(nonfinite_mid["rainIntensity"]) > float(nonfinite_tick["rainIntensity"]) and nonfinite._drops > prev_drops, "mid-transition non-finite rain continues advancing")
		check(is_equal_approx(float(nonfinite_mid["rainIntensity"]), float(omitted_mid["rainIntensity"])), "mid-transition rainfall matches omitted baseline")
		check(is_equal_approx(float(nonfinite_mid["surfaceWetness"]), float(omitted_mid["surfaceWetness"])), "mid-transition surfaceWetness matches omitted baseline")
		check(is_equal_approx(float(nonfinite_mid["puddleCoverage"]), float(omitted_mid["puddleCoverage"])), "mid-transition puddleCoverage matches omitted baseline")
		check(is_equal_approx(nonfinite._drops, omitted._drops), "mid-transition drops match omitted baseline")
		omitted.dispose()
		nonfinite.dispose()
	var overridden := runtime.load_world_from_dict(data["manifest"].duplicate(true))
	check(not overridden.set_weather("rain").is_empty(), "rain preset selected for finite override")
	overridden.set_wetness({"rainIntensity": 0.0})
	check(is_equal_approx(overridden._wet_target_rain, 0.0) and is_equal_approx(overridden._drops, 0.0) and is_equal_approx(overridden._drops_target, 0.0), "finite zero override replaces nonzero pending targets")
	var held_zero := overridden.update_wetness(2.0)
	check(is_equal_approx(float(held_zero["rainIntensity"]), 0.0) and is_equal_approx(overridden._drops, 0.0), "finite zero override stays at zero after tick")
	overridden.set_weather("rain")
	var mid := overridden.update_wetness(1.0)
	var cur := float(mid["rainIntensity"])
	check(cur > 0.0 and not is_equal_approx(cur, overridden._wet_target_rain), "mid-transition rain differs from pending target")
	overridden.set_wetness({"rainIntensity": cur})
	check(is_equal_approx(overridden._wet_target_rain, cur) and is_equal_approx(overridden._drops, cur) and is_equal_approx(overridden._drops_target, cur), "mid-transition finite override equal to current intensity replaces pending targets")
	var held_mid := overridden.update_wetness(2.0)
	check(is_equal_approx(float(held_mid["rainIntensity"]), cur) and is_equal_approx(overridden._drops, cur), "mid-transition finite override holds overridden intensity")
	overridden.dispose()
	var pdoc: Dictionary = data["manifest"].duplicate(true)
	var base := {"wetness": 1.0, "cloud": 1.0, "rain": 1.0, "rippleRate": 1.0, "impact": null}
	var mkp := func(id: String, resp):
		var row := {"preset": id, "climates": ["temperate"], "fogMultiplier": 1.0, "windSpeed": 1.0, "precipKind": "rain", "precipIntensity": 1.0}
		if resp != null: row["response"] = resp
		return row
	pdoc["worldState"]["weatherPresets"] = [mkp.call("p_dry", base.merged({"puddleLevel": 0.0})), mkp.call("p_high", base.merged({"puddleLevel": 0.8})), mkp.call("p_omit", base), mkp.call("rain", null)]
	for seq in [[["p_dry", 120.0, 0.0]], [["p_omit", 120.0, 0.6389423960552447]], [["rain", 240.0, 0.8210591040563714]], [["p_high", 120.0, 0.6917317734107099], ["p_dry", 60.0, 0.5387212468076324], ["p_omit", 60.0, 0.7354740766665852]]]:
		var pw := runtime.load_world_from_dict(pdoc.duplicate(true))
		for step in seq:
			pw.set_weather(step[0])
			check(is_equal_approx(float(pw.update_wetness(step[1])["puddleCoverage"]), float(step[2])), "puddle " + step[0])
		pw.dispose()

func verify_water_unload(runtime: AshfoxRuntime, data: Dictionary) -> void:
	var mk := func(y: float) -> Node3D:
		var node := Node3D.new()
		var mi := MeshInstance3D.new()
		var mesh := ArrayMesh.new()
		var arr := []
		arr.resize(Mesh.ARRAY_MAX)
		arr[Mesh.ARRAY_VERTEX] = PackedVector3Array([Vector3(-8.0, y, -8.0), Vector3(8.0, y, -8.0), Vector3(0.0, y, 12.0)])
		mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arr)
		var sm := StandardMaterial3D.new()
		sm.resource_name = "world_water"
		mesh.surface_set_material(0, sm)
		mi.mesh = mesh
		node.add_child(mi)
		return node
	var water_doc: Dictionary = data["manifest"].duplicate(true)
	for cm in water_doc.get("chunks", []):
		cm.erase("giBinPath"); cm.erase("giBrickCount"); cm.erase("voxelGi")
	var w: AshfoxRuntime.AshfoxWorldHandle = runtime.load_world_from_dict(water_doc)
	var fresh: AshfoxRuntime.AshfoxWorldHandle = runtime.load_world_from_dict(water_doc.duplicate(true))
	var water_mat := ShaderMaterial.new()
	water_mat.shader = load("res://ashfox_world_water.gdshader") as Shader
	w.set_water_material(water_mat)
	fresh.set_water_material(water_mat)
	var shore_sh := Shader.new()
	shore_sh.code = "shader_type spatial; uniform sampler2D shore_map; uniform vec4 shore_bounds; uniform vec4 shore_range; void fragment() {}"
	var shore_mat := ShaderMaterial.new()
	shore_mat.shader = shore_sh
	w._track_terrain_arr_mat(shore_mat)
	var cam := Camera3D.new()
	runtime.add_child(cam)
	cam.global_position = Vector3(0.0, 5.0, 0.0)
	fresh.register_chunk(0, 1, mk.call(2.0))
	w.register_chunk(0, 0, mk.call(8.0))
	w.register_chunk(0, 1, mk.call(2.0))
	check(is_equal_approx(w.resolve_water_y_at(Vector3.ZERO), 8.0) and is_equal_approx(w.update_underwater_optics(cam), 1.0), "overlapping max water")
	check(w.unload_chunk(0, 0) and not w.unload_chunk(0, 0), "unload higher water idempotent")
	check(is_equal_approx(w.resolve_water_y_at(Vector3.ZERO), 2.0) and is_equal_approx(w.update_underwater_optics(cam), 0.0), "unload reveals surviving water and optics")
	check(w._shore_tex != null and w._shore_bounds == fresh._shore_bounds and w._shore_range == fresh._shore_range and w._shore_tex.get_image().get_data() == fresh._shore_tex.get_image().get_data(), "shore matches fresh surviving grid")
	check(shore_mat.get_shader_parameter("shore_map") == w._shore_tex, "shore binding updated on partial unload")
	w.register_chunk(0, 1, mk.call(1.0))
	check(is_equal_approx(w.resolve_water_y_at(Vector3.ZERO), 1.0), "lower replacement replaces old max")
	w.register_chunk(0, 1, mk.call(8.0))
	var last_mat := ((w._chunks["0_1"]["node"] as Node3D).get_child(0) as MeshInstance3D).get_active_material(0) as ShaderMaterial
	check(is_equal_approx(w.update_underwater_optics(cam), 1.0) and w.unload_chunk(0, 1) and not w.unload_chunk(0, 1), "final unload while underwater")
	check(not w._has_water_grid and w._shore_tex == null and w._shore_range == Vector4(0.0, 1.0, 0.0, 0.0) and shore_mat.get_shader_parameter("shore_map") == null, "final unload clears shore bindings")
	check(is_equal_approx(float(last_mat.get_shader_parameter("underwater_factor")), 0.0) and is_equal_approx(w.update_underwater_optics(cam), 0.0), "final unload resets underwater optics")
	w.register_chunk(0, 1, mk.call(2.0))
	check(is_equal_approx(w.resolve_water_y_at(Vector3.ZERO), 2.0) and w._shore_tex.get_image().get_data() == fresh._shore_tex.get_image().get_data(), "reload matches fresh grid")
	var base_body := {"kind": "ocean", "preset": "open_ocean", "shoreExtinctionPerMeter": [0.1, 0.1, 0.1], "scatterAlbedo": [0.1, 0.2, 0.3], "fresnelMax": 0.98, "minSurfaceAlpha": 0.2, "toksvigDistMeters": 10.0, "toksvigRoughnessGain": 0.2, "causticStrength": 0.2, "foamStyle": "contact", "foamStrength": 0.2, "foamBandWidthM": 1.0, "foamPersistenceS": 1.0, "waveScale": 0.2, "choppiness": 0.1, "flowSpeedScale": 1.0, "clarity": 0.8, "godRayStrength": 0.2, "underwaterClarity": 0.8}
	w.manifest["water"] = [base_body.merged({"id": "calm", "extinctionPerMeter": [0.0, 0.0, 0.0], "fresnelF0": 0.0, "ggxRoughness": 0.05, "refractionStrength": 0.0}), base_body.merged({"id": "deep", "extinctionPerMeter": [0.5, 0.2, 0.1], "fresnelF0": 0.04, "ggxRoughness": 0.15, "refractionStrength": 0.04})]
	var host_water := StandardMaterial3D.new()
	host_water.albedo_color = Color(1.0, 1.0, 1.0, 0.9)
	w.set_water_material(host_water)
	var wb0 := w._body_material(0, null) as StandardMaterial3D
	var wb1 := w._body_material(1, null) as StandardMaterial3D
	var wb1_d := w._body_material(1, null, 2.0) as StandardMaterial3D
	check(wb0 != wb1 and wb0 != host_water and not wb0.refraction_enabled and wb0.refraction_scale == 0.0 and wb0.metallic_specular == 0.0, "water body 0 disables zero refraction and specular")
	check(wb1.refraction_enabled and is_equal_approx(wb1.refraction_scale, 0.04) and is_equal_approx(wb1.roughness, 0.15) and is_equal_approx(wb1.metallic_specular, 0.5), "water body 1 binds optical coefficients")
	check(wb1.albedo_color == host_water.albedo_color and wb1.get_meta("ashfox_water_binding")["unsupported"].has("extinctionPerMeter_requires_scene_depth_m"), "water without scene depth avoids invented absorption")
	check(is_equal_approx(wb1_d.albedo_color.r, exp(-1.0)) and is_equal_approx(wb1_d.albedo_color.g, exp(-0.4)) and is_equal_approx(wb1_d.albedo_color.b, exp(-0.2)), "water with scene depth applies Beer-Lambert extinction")
	check(w._body_material(99, null) == host_water and not host_water.refraction_enabled and host_water.albedo_color == Color(1.0, 1.0, 1.0, 0.9), "out-of-range water body does not substitute body 0 or mutate host")
	var r_img := Image.create(2, 2, false, Image.FORMAT_RGBA8)
	var std_a := StandardMaterial3D.new()
	std_a.normal_texture = ImageTexture.create_from_image(r_img)
	var std_b := StandardMaterial3D.new()
	std_b.normal_texture = ImageTexture.create_from_image(r_img)
	check(w._body_material(0, std_a) == wb0 and w._body_material(0, std_b) == wb0, "native clone reuses cache across unused ripple textures")
	w.set_water_material(water_mat)
	check(w._body_material(99, std_a) == null and w._body_material(-1, std_a) == null and w._body_material(1.5, std_a) == null and w._water_by_body.is_empty(), "shader mode rejects invalid bodies without body-0 cache")
	var h_one: Node3D = mk.call(0.0)
	var h_two: Node3D = mk.call(0.0)
	var h_none: Node3D = mk.call(0.0)
	fresh.register_horizon(h_one)
	check((h_one.get_child(0) as MeshInstance3D).get_surface_override_material(0) != null and fresh._water_binding_errors.is_empty(), "single-body unindexed horizon binds body 0")
	w.register_horizon(h_two)
	check((h_two.get_child(0) as MeshInstance3D).get_surface_override_material(0) == null and not w._water_binding_errors.is_empty() and w._water_by_body.is_empty(), "two-body unindexed horizon reports ambiguity without caching body 0")
	var no_w_doc: Dictionary = water_doc.duplicate(true)
	no_w_doc["water"] = []
	var nw := runtime.load_world_from_dict(no_w_doc)
	nw.set_water_material(host_water)
	nw.register_horizon(h_none)
	check(nw._water_binding_errors.is_empty() and nw._water_by_body.is_empty(), "no-water horizon binds without body-0 cache")
	nw.dispose()
	cam.free()
	w.dispose()
	fresh.dispose()

func _run() -> void:
	var boxes := []
	for id in ["garden", "weather_garden_firefly"]:
		boxes.append({"preset": "firefly", "shape": "box", "seed": id, "min": [0, 0, 0], "max": [1, 1, 1], "stageMask": 15, "rateScale": 1})
	var rows := []
	var error := AshfoxRuntime.AshfoxWorldHandle._ambient_rows({"ambientEmitters": boxes}, rows, 1024)
	check(error.is_empty() and rows == boxes, "ambient rows preserve both authored seeds")
	var data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://wet.json"))
	var runtime := AshfoxRuntime.new()
	root.add_child(runtime)
	preload("res://lighting.gd").run(runtime, data, check, night_world, stream_scatter)
	verify_grades(runtime, data)
	verify_integer_bins(runtime, data)
	verify_points(runtime, data)
	verify_water_unload(runtime, data)
	verify_wetness_nonfinite_rain(runtime, data)
	var world_doc: Dictionary = data["manifest"].duplicate(true)
	for cm in world_doc.get("chunks", []):
		cm.erase("giBinPath"); cm.erase("giBrickCount"); cm.erase("voxelGi")
	var world := runtime.load_world_from_dict(world_doc)
	verify_bat(runtime, world)
	var other_doc: Dictionary = world_doc.duplicate(true)
	for meta in other_doc["chunks"]:
		meta["boxColliders"] = []
	var other := runtime.load_world_from_dict(other_doc)
	var water_mat := ShaderMaterial.new()
	water_mat.shader = load("res://ashfox_world_water.gdshader") as Shader
	world.set_water_material(water_mat)
	world.register_chunk(1,1,Node3D.new())
	other.register_chunk(0,1,Node3D.new())
	var raw_glb: Dictionary = data["rawGlb"]
	var chunk_bytes := FileAccess.get_file_as_bytes("res://raw/chunk.glb")
	var chunk_sha256 := sha256_hex(chunk_bytes)
	check(chunk_bytes.size() == int(raw_glb["chunkBytes"]) and chunk_sha256 == str(raw_glb["chunkSha256"]), "compiled chunk.glb bytes match shared .NET input")
	var parsed_chunk := AshfoxRuntime.AshfoxWorldBatch._parse_glb_chunks(chunk_bytes)
	var req_exts: Array = parsed_chunk.get("doc", {}).get("extensionsRequired", [])
	check(req_exts.has("KHR_mesh_quantization") and req_exts.has("EXT_meshopt_compression"), "unchanged chunk.glb retains required glTF extensions")
	var cam_bytes := FileAccess.get_file_as_bytes("res://raw/camera.glb")
	var cam_sha256 := sha256_hex(cam_bytes)
	check(cam_bytes.size() == int(raw_glb["cameraBytes"]) and cam_sha256 == str(raw_glb["cameraSha256"]), "compiled camera.glb bytes match shared .NET input")
	var chunk_node := build_chunk_node(chunk_bytes)
	world.register_chunk(0, 1, chunk_node, PackedByteArray(), PackedByteArray(), PackedByteArray(), chunk_bytes)
	var first_water_sky := verify_chunk(chunk_node, world, data["scatterGolden"])
	var first_golden := PackedFloat32Array()
	for point in data["golden"]:
		var pos := Vector3(point["x"], point["y"], point["z"])
		var actual := world.query_wet_exposure_at(pos)
		check(is_equal_approx(actual, float(point["exposure"])), "roof/halo golden")
		first_golden.append(actual)
	world.unload_chunk(0, 1)
	await process_frame
	chunk_node = build_chunk_node(chunk_bytes)
	world.register_chunk(0, 1, chunk_node, PackedByteArray(), PackedByteArray(), PackedByteArray(), chunk_bytes)
	var second_water_sky := verify_chunk(chunk_node, world, data["scatterGolden"])
	check(first_water_sky == second_water_sky, "repeated chunk registration preserves wet UV values")
	for i in range(data["golden"].size()):
		var point: Dictionary = data["golden"][i]
		var pos := Vector3(point["x"], point["y"], point["z"])
		check(is_equal_approx(world.query_wet_exposure_at(pos), first_golden[i]), "repeated roof golden query stable")
	verify_mixed_surface_fallback()
	var shared := StandardMaterial3D.new()
	var img := Image.create(2,2,false,Image.FORMAT_RGBA8)
	img.fill(Color(0.3,0.7,0.2,0.45))
	var tex := ImageTexture.create_from_image(img)
	shared.albedo_texture = tex
	shared.metallic = 0.7
	shared.metallic_texture = tex
	shared.metallic_texture_channel = BaseMaterial3D.TEXTURE_CHANNEL_BLUE
	shared.roughness = 0.35
	shared.roughness_texture = tex
	shared.roughness_texture_channel = BaseMaterial3D.TEXTURE_CHANNEL_GREEN
	shared.emission_enabled = true
	shared.emission = Color(0.6,0.2,0.9)
	shared.emission_texture = tex
	shared.emission_energy_multiplier = 1.8
	shared.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
	shared.alpha_scissor_threshold = 0.32
	shared.cull_mode = BaseMaterial3D.CULL_DISABLED
	var scene := prefab(shared,true)
	var armor_material := shared.duplicate() as StandardMaterial3D
	armor_material.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	var armor_scene := prefab(armor_material,false)
	var a := runtime.spawn("hero",scene,world,Vector3(-4,1,8))
	var b := runtime.spawn("hero",scene,other,Vector3(-4,1,8))
	var armor_a := a.equip("chest",armor_scene,"mail")
	var armor_b := b.equip("chest",armor_scene,"mail")
	for actor in [a,b,armor_a,armor_b]:
		verify_actor(actor,0.0 if actor == a or actor == armor_a else 1.0,0.0)
		verify_pbr(actor,shared if actor == a or actor == b else armor_material)
	var orm := ORMMaterial3D.new()
	orm.orm_texture = tex
	orm.metallic = 0.0
	orm.roughness = 0.35
	var orm_actor := runtime.spawn("orm", prefab(orm, false), other, Vector3(-10, 1, 8))
	verify_actor(orm_actor, 1.0, 0.0)
	verify_orm(orm_actor, orm)
	world.set_wetness({"surfaceWetness":0.8})
	other.set_wetness({"surfaceWetness":0.4})
	runtime.update(0.01)
	for actor in [a,b,armor_a,armor_b]:
		verify_pbr(actor,shared if actor == a or actor == b else armor_material)
	verify_actor(a,0.0,0.8)
	verify_actor(b,1.0,0.4)
	verify_actor(armor_a,0.0,0.8)
	verify_actor(armor_b,1.0,0.4)
	a.position = Vector3(-10,1,8)
	armor_a.position = Vector3(6,0,0)
	runtime.update(0.01)
	verify_actor(a,1.0,0.8)
	verify_actor(armor_a,0.0,0.8)
	check(actor_mesh(a).get_active_material(0) != actor_mesh(b).get_active_material(0),"shared prefab materials isolated")
	check(shared is StandardMaterial3D,"borrowed prefab material unchanged")
	var sh := Shader.new()
	sh.code = "shader_type spatial; uniform float uAshfoxSurfaceWetness = 0.0; uniform float entity_sky_exposure = 1.0; void fragment() { ALBEDO = vec3(1.0-uAshfoxSurfaceWetness*entity_sky_exposure); }"
	var custom := ShaderMaterial.new()
	custom.shader = sh
	custom.set_shader_parameter("uAshfoxSurfaceWetness",0.0)
	var custom_scene := prefab(custom,true)
	var ca := runtime.spawn("custom",custom_scene,world,Vector3(-4,1,8))
	var cb := runtime.spawn("custom",custom_scene,other,Vector3(-4,1,8))
	runtime.update(0.01)
	var ma := actor_mesh(ca).get_active_material(0) as ShaderMaterial
	var mb := actor_mesh(cb).get_active_material(0) as ShaderMaterial
	check(ma != custom and mb != custom and ma != mb,"shared ShaderMaterial cloned per entity")
	check(is_equal_approx(float(ma.get_shader_parameter("uAshfoxSurfaceWetness")),0.8),"first custom world")
	check(is_equal_approx(float(mb.get_shader_parameter("uAshfoxSurfaceWetness")),0.4),"second custom world")
	check(is_equal_approx(float(ma.get_shader_parameter("entity_sky_exposure")),0.0),"custom shader actually receives dry exposure")
	check(is_equal_approx(float(mb.get_shader_parameter("entity_sky_exposure")),1.0),"custom shader actually receives open exposure")
	check(is_equal_approx(float(custom.get_shader_parameter("uAshfoxSurfaceWetness")),0.0),"custom template stays dry")
	runtime.update(0.01)
	check(actor_mesh(ca).get_active_material(0) == ma and actor_mesh(cb).get_active_material(0) == mb,"custom variants reused")
	var disposed_variant: WeakRef = weakref(ma)
	ma = null
	ca.queue_free()
	await process_frame
	runtime.update(0.01)
	check(disposed_variant.get_ref() == null and actor_mesh(cb).get_active_material(0) == mb,"disposed entity releases only its material variant")
	var inst_shader := Shader.new()
	inst_shader.code = "shader_type spatial; uniform float uAshfoxSurfaceWetness = 0.0; instance uniform float entity_sky_exposure = 1.0; void fragment() { ALBEDO = vec3(1.0-uAshfoxSurfaceWetness*entity_sky_exposure); }"
	var inst_template := ShaderMaterial.new()
	inst_template.shader = inst_shader
	inst_template.set_shader_parameter("uAshfoxSurfaceWetness",0.0)
	var inst_scene := prefab(inst_template,true)
	var ia := runtime.spawn("instance_shader",inst_scene,world,Vector3(-4,1,8))
	var ib := runtime.spawn("instance_shader",inst_scene,other,Vector3(-4,1,8))
	runtime.update(0.01)
	verify_actor(ia,0.0,0.8)
	verify_actor(ib,1.0,0.4)
	check(actor_mesh(ia).get_active_material(0) != actor_mesh(ib).get_active_material(0),"instance-uniform ShaderMaterial variants isolated")
	check(is_equal_approx(float(inst_template.get_shader_parameter("uAshfoxSurfaceWetness")),0.0),"instance-uniform template unchanged")
	var unsupported_shader := Shader.new()
	unsupported_shader.code = "shader_type spatial; uniform float uAshfoxSurfaceWetness = 0.0; void fragment() { ALBEDO = vec3(uAshfoxSurfaceWetness); }"
	var unsupported := ShaderMaterial.new()
	unsupported.shader = unsupported_shader
	unsupported.set_shader_parameter("uAshfoxSurfaceWetness",0.13)
	var rejected := runtime.spawn("unsupported",prefab(unsupported,false),world,Vector3(-4,1,8))
	runtime.update(0.01)
	check(actor_mesh(rejected).get_active_material(0) == unsupported and is_equal_approx(float(unsupported.get_shader_parameter("uAshfoxSurfaceWetness")),0.13),"unsupported custom ABI is explicitly left untouched")
	var translated := Node3D.new()
	runtime.add_child(translated)
	translated.position = Vector3(-4,1,8)
	var bat := PackedByteArray()
	bat.resize(24)
	var clips := {"idle":{"startRow":0,"frameCount":1,"durationSeconds":1}}
	var first_texture: Texture2D
	for i in range(3):
		var crowd := runtime.create_crowd("crowd",BoxMesh.new(),bat,world,3,1,clips,translated,2)
		if i == 0:
			first_texture = crowd.bat_texture
		check(first_texture == crowd.bat_texture, "repeated creation reuses the BAT")
		crowd.add(Transform3D.IDENTITY)
		crowd.add(Transform3D(Basis.IDENTITY,Vector3(-6,0,0)))
		runtime.update(0.01)
		check(is_equal_approx(crowd.get_instance_wet_exposure(0),0.0),"parented indoor crowd")
		check(is_equal_approx(crowd.get_instance_wet_exposure(1),1.0),"parented outdoor crowd")
		var mat_ref: WeakRef = weakref(crowd.material)
		crowd.dispose()
		await process_frame
		check(world._bound_crowds.is_empty() and mat_ref.get_ref()==null,"disposed crowd releases BAT material")
	check(AshfoxRuntime.ASHFOX_P2_PRODUCERS == ["voxelGi", "depthSurface"], "native Godot P2 producers exclude sunVisibility")
	for removed in ["ashfox_sunVisibility_sun_visibility.gd", "ashfox_sunVisibility_sun_shafts.gdshader", "ashfox_sunVisibility_sun_shafts_upsample.gdshader", "ashfox_voxelGi_voxel_gi_propagate.gdshader"]:
		check(not FileAccess.file_exists("res://" + removed), "deleted mirror absent from bundle: " + removed)
	preload("res://conformance.gd").run(runtime, data, check)
	runtime.dispose()
	runtime.queue_free()
	await process_frame
	if failures == 0:
		print("ASHFOX_RAW_GLB_SHA256:" + chunk_sha256 + ":" + cam_sha256)
		print("ASHFOX_NATIVE_WET_OK")
	quit(0 if failures == 0 else 1)
