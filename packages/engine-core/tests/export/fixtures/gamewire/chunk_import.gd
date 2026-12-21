extends SceneTree

var failures := 0

func _initialize() -> void:
	call_deferred("_run")

func check(condition: bool, label: String) -> void:
	if not condition:
		failures += 1
		push_error("chunk import probe: " + label)

func hash_indices(indices: PackedInt32Array) -> int:
	var h: int = 0
	for idx in indices:
		h = (h * 31 + idx) & 0x7FFFFFFF
	return h

func accum_xform(node: Node3D, stop: Node) -> Transform3D:
	var xf := node.transform
	var cur := node.get_parent()
	while cur != null and cur != stop:
		if cur is Node3D:
			xf = (cur as Node3D).transform * xf
		cur = cur.get_parent()
	return xf

func check_vec2_stream(got: PackedVector2Array, spec: Variant, key: String, label: String) -> void:
	if spec == null:
		return
	var ref: Dictionary = spec
	check(got.size() == int(ref["samples"][2][0]) + 1, label + " " + key + " count")
	if got.is_empty():
		return
	var rmin: Array = ref["min"]
	var rmax: Array = ref["max"]
	var tol := 1e-3
	var lo := got[0]
	var hi := got[0]
	for v in got:
		lo = Vector2(minf(lo.x, v.x), minf(lo.y, v.y))
		hi = Vector2(maxf(hi.x, v.x), maxf(hi.y, v.y))
	check(absf(lo.x - float(rmin[0])) <= tol and absf(lo.y - float(rmin[1])) <= tol, label + " " + key + " min")
	check(absf(hi.x - float(rmax[0])) <= tol and absf(hi.y - float(rmax[1])) <= tol, label + " " + key + " max")
	for sample in ref["samples"]:
		var si := int(sample[0])
		var sv := got[si]
		check(absf(sv.x - float(sample[1])) <= tol and absf(sv.y - float(sample[2])) <= tol, label + " " + key + " sample")

func verify_chunk_refs(root_node: Node3D, refs: Array, label: String) -> void:
	for r in refs:
		var ref: Dictionary = r
		var node_name := String(ref["node"])
		var found := root_node if root_node.name == node_name else root_node.find_child(node_name, true, false)
		var mi := found as MeshInstance3D
		var p_label := "%s:%s[%d]" % [label, node_name, int(ref["prim"])]
		check(mi != null and mi.mesh != null, p_label + " mesh node exists")
		if mi == null or mi.mesh == null:
			continue
		var s := int(ref["prim"])
		check(s < mi.mesh.get_surface_count(), p_label + " surface exists")
		if s >= mi.mesh.get_surface_count():
			continue
		var arrays := mi.mesh.surface_get_arrays(s)
		var verts: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
		var indices: PackedInt32Array = arrays[Mesh.ARRAY_INDEX]
		check(verts.size() == int(ref["verts"]) and verts.size() > 0, p_label + " vertex count")
		check(indices.size() == int(ref["count"]) and indices.size() > 0, p_label + " index count")
		check(hash_indices(indices) == int(ref["idx_hash"]), p_label + " index topology hash")
		for tri in ref["tris"]:
			var ti := int(tri[0])
			check(indices[ti] == int(tri[1]) and indices[ti + 1] == int(tri[2]) and indices[ti + 2] == int(tri[3]), p_label + " triangle triple")
		var xf := accum_xform(mi, root_node.get_parent())
		var lo := xf * verts[0]
		var hi := lo
		for v in verts:
			var w := xf * v
			lo = Vector3(minf(lo.x, w.x), minf(lo.y, w.y), minf(lo.z, w.z))
			hi = Vector3(maxf(hi.x, w.x), maxf(hi.y, w.y), maxf(hi.z, w.z))
		var rmin: Array = ref["min"]
		var rmax: Array = ref["max"]
		var tol := float(ref["tol"])
		for a in range(3):
			check(absf(lo[a] - float(rmin[a])) <= tol and absf(hi[a] - float(rmax[a])) <= tol, p_label + " bounds axis %d" % a)
		if ref["norm"] != null:
			var nref: Dictionary = ref["norm"]
			var norms: PackedVector3Array = arrays[Mesh.ARRAY_NORMAL]
			check(norms.size() == verts.size(), p_label + " normal count")
			var nb := xf.basis.inverse().transposed()
			var nsum := Vector3.ZERO
			for nv in norms:
				nsum += nv
			for sample in nref["samples"]:
				var si := int(sample[0])
				var rn := Vector3(float(sample[1]), float(sample[2]), float(sample[3])).normalized()
				check(norms[si].dot(rn) >= 0.99, p_label + " normal sample dir")
				var wn := (nb * norms[si]).normalized()
				check(wn.is_finite() and absf(wn.length() - 1.0) < 1e-3, p_label + " world normal unit")
			var avg: Array = nref["avg"]
			var ravg := Vector3(float(avg[0]), float(avg[1]), float(avg[2]))
			if ravg.length_squared() > 1e-4 and nsum.length_squared() > 1e-4:
				check(nsum.normalized().dot(ravg.normalized()) >= 0.99, p_label + " normal avg dir")
		var uv0: PackedVector2Array = arrays[Mesh.ARRAY_TEX_UV] if arrays[Mesh.ARRAY_TEX_UV] != null else PackedVector2Array()
		var uv1: PackedVector2Array = arrays[Mesh.ARRAY_TEX_UV2] if arrays[Mesh.ARRAY_TEX_UV2] != null else PackedVector2Array()
		check_vec2_stream(uv0, ref["uv0"], "uv0", p_label)
		check_vec2_stream(uv1, ref["uv1"], "uv1", p_label)
		var mat := mi.mesh.surface_get_material(s)
		var want_mat := String(ref["mat"])
		if not want_mat.is_empty():
			check(mat != null and mat.resource_name == want_mat, p_label + " material name " + want_mat)

func verify_registered(root_node: Node3D, refs: Array, label: String) -> void:
	var seen := {}
	for r in refs:
		var node_name := String((r as Dictionary)["node"])
		if seen.has(node_name):
			continue
		seen[node_name] = true
		var found := root_node if root_node.name == node_name else root_node.find_child(node_name, true, false)
		check(found != null, label + " registered node " + node_name)
		if found is MeshInstance3D:
			var mi := found as MeshInstance3D
			check(mi.mesh != null and mi.mesh.get_surface_count() > 0 and mi.mesh.surface_get_array_len(0) > 0, label + " nonempty mesh " + node_name)
		elif found is MultiMeshInstance3D:
			var mmi := found as MultiMeshInstance3D
			check(mmi.multimesh != null and mmi.multimesh.mesh != null and mmi.multimesh.mesh.get_surface_count() > 0, label + " nonempty multimesh " + node_name)

func encode_glb(doc: Dictionary, bin: PackedByteArray) -> PackedByteArray:
	var jb := JSON.stringify(doc).to_utf8_buffer()
	while jb.size() % 4 != 0:
		jb.append(0x20)
	var bb := bin.duplicate()
	while bb.size() % 4 != 0:
		bb.append(0)
	var total := 20 + jb.size() + (8 + bb.size() if not bb.is_empty() else 0)
	var out := PackedByteArray()
	out.resize(total)
	out.encode_u32(0, 0x46546C67)
	out.encode_u32(4, 2)
	out.encode_u32(8, total)
	out.encode_u32(12, jb.size())
	out.encode_u32(16, 0x4E4F534A)
	for i in range(jb.size()):
		out[20 + i] = jb[i]
	if not bb.is_empty():
		var off := 20 + jb.size()
		out.encode_u32(off, bb.size())
		out.encode_u32(off + 4, 0x004E4942)
		for i in range(bb.size()):
			out[off + 8 + i] = bb[i]
	return out

func find_mo(doc: Dictionary, mode: String) -> Dictionary:
	for bv in doc.get("bufferViews", []):
		var mo: Variant = (bv as Dictionary).get("extensions", {}).get("EXT_meshopt_compression")
		if mo is Dictionary and (mo as Dictionary).get("mode") == mode:
			return mo as Dictionary
	return {}

func make_tri_glb(indices: Array) -> PackedByteArray:
	var bin := PackedByteArray()
	bin.resize(36 + indices.size() * 2)
	var pts := [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]
	for i in range(pts.size()):
		bin.encode_float(i * 4, float(pts[i]))
	for i in range(indices.size()):
		bin.encode_u16(36 + i * 2, int(indices[i]))
	return encode_glb({
		"asset": {"version": "2.0"}, "scenes": [{"nodes": [0]}],
		"nodes": [{"name": "b", "mesh": 0}],
		"meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
		"buffers": [{"byteLength": bin.size()}],
		"bufferViews": [
			{"buffer": 0, "byteOffset": 0, "byteLength": 36},
			{"buffer": 0, "byteOffset": 36, "byteLength": indices.size() * 2},
		],
		"accessors": [
			{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"},
			{"bufferView": 1, "componentType": 5123, "count": indices.size(), "type": "SCALAR"},
		],
	}, bin)

func verify_rejections(chunk_bytes: PackedByteArray) -> void:
	var reject := func(label: String, bytes: PackedByteArray) -> void:
		var res := AshfoxRuntime.AshfoxWorldChunkImport.import_glb(bytes)
		check(not bool(res["ok"]) and res["node"] == null and not String(res["error"]).is_empty(), "reject " + label)
	reject.call("truncated GLB", PackedByteArray([1, 2, 3, 4]))
	reject.call("oob index", make_tri_glb([0, 1, 99]))
	reject.call("odd index", make_tri_glb([0, 1]))
	var parsed := AshfoxRuntime.AshfoxWorldBatch._parse_glb_chunks(chunk_bytes)
	var base_doc: Dictionary = parsed["doc"]
	var base_bin := chunk_bytes.slice(parsed.bin_start, parsed.bin_end)
	var d := base_doc.duplicate(true)
	var b := base_bin.duplicate()
	b[int(find_mo(d, "TRIANGLES").get("byteOffset", 0))] = 0xE0
	reject.call("bad tri magic", encode_glb(d, b))
	d = base_doc.duplicate(true)
	var tmo := find_mo(d, "TRIANGLES")
	tmo["byteLength"] = int(tmo["byteLength"]) - 1
	reject.call("trunc tri", encode_glb(d, base_bin))
	d = base_doc.duplicate(true)
	b = base_bin.duplicate()
	b[int(find_mo(d, "ATTRIBUTES").get("byteOffset", 0))] = 0xA1
	reject.call("bad attr magic", encode_glb(d, b))
	d = base_doc.duplicate(true)
	var req: Array = d.get("extensionsRequired", [])
	req.append("KHR_draco_mesh_compression")
	d["extensionsRequired"] = req
	reject.call("unsupported ext", encode_glb(d, base_bin))
	d = base_doc.duplicate(true)
	find_mo(d, "TRIANGLES")["mode"] = "INDICES"
	reject.call("unsupported mode", encode_glb(d, base_bin))
	d = base_doc.duplicate(true)
	find_mo(d, "ATTRIBUTES")["filter"] = "OCTAHEDRAL"
	reject.call("unsupported filter", encode_glb(d, base_bin))
	d = base_doc.duplicate(true)
	d["nodes"][0]["children"] = [0]
	reject.call("cyclic nodes", encode_glb(d, base_bin))
	d = base_doc.duplicate(true)
	d["meshes"][0]["primitives"][0]["attributes"].erase("POSITION")
	reject.call("missing position", encode_glb(d, base_bin))
	d = base_doc.duplicate(true)
	d["meshes"][0]["primitives"][0]["mode"] = 0
	reject.call("non-triangle mode", encode_glb(d, base_bin))

func verify_water_body_identity(runtime: AshfoxRuntime, cfg: Dictionary, chunk_bytes: PackedByteArray, water_mat: ShaderMaterial) -> void:
	var parsed := AshfoxRuntime.AshfoxWorldBatch._parse_glb_chunks(chunk_bytes)
	var base_doc: Dictionary = parsed["doc"]
	var base_bin := chunk_bytes.slice(parsed.bin_start, parsed.bin_end)
	var two_doc: Dictionary = cfg["manifest"].duplicate(true)
	var b0: Dictionary = two_doc["water"][0].duplicate(true)
	two_doc["water"] = [
		b0.merged({"id": "calm", "extinctionPerMeter": [0.0, 0.0, 0.0], "fresnelF0": 0.0, "ggxRoughness": 0.05, "refractionStrength": 0.0}, true),
		b0.merged({"id": "deep", "extinctionPerMeter": [0.5, 0.2, 0.1], "fresnelF0": 0.04, "ggxRoughness": 0.15, "refractionStrength": 0.04}, true),
	]
	var two_err := AshfoxRuntime.AshfoxWorldWire.manifest_error(two_doc)
	check(two_err.is_empty(), "two-body water manifest valid: " + two_err)
	if not two_err.is_empty(): return
	var open := func(glb: PackedByteArray, host: Material, label: String) -> Array:
		var res := AshfoxRuntime.AshfoxWorldChunkImport.import_glb(glb)
		var node := res["node"] as Node3D
		var w: AshfoxRuntime.AshfoxWorldHandle = runtime.load_world_from_dict(two_doc.duplicate(true))
		if w == null or not bool(res["ok"]) or node == null:
			check(false, "load/import " + label)
			if node != null: node.free()
			if w != null: w.dispose()
			return []
		w.set_water_material(host)
		if not w.register_chunk(0, 1, node, PackedByteArray(), PackedByteArray(), PackedByteArray(), glb):
			check(false, "register " + label)
			w.dispose()
			return []
		return [w, node.find_child("c_0_1_LOD0_water", true, false) as MeshInstance3D]
	for bad in ["missing", 1.5, -1, 99]:
		var d := base_doc.duplicate(true)
		for m in d.get("materials", []):
			var cfg_w: Variant = m.get("extras", {}).get("ashfoxWater")
			if cfg_w is Dictionary:
				if bad is String: cfg_w.erase("bodyIndex")
				else: cfg_w["bodyIndex"] = bad
		var host := StandardMaterial3D.new()
		var got: Array = open.call(encode_glb(d, base_bin), host, "bad water " + str(bad))
		if got.is_empty(): continue
		var bw: AshfoxRuntime.AshfoxWorldHandle = got[0]
		var mi: MeshInstance3D = got[1]
		check(mi != null and mi.get_surface_override_material(0) == null and mi.get_surface_override_material(1) == null and bw._water_by_body.is_empty() and not bw._water_binding_errors.is_empty() and not host.refraction_enabled, "reject bad water " + str(bad))
		if mi != null and not (bad is int and bad == 99):
			check(not (mi.mesh is AshfoxRuntime.AshfoxWorldBatch.SurfaceMesh) and mi.has_meta("ashfox_water_error"), "import rejects malformed " + str(bad))
		elif mi != null:
			bw.set_water_material(water_mat)
			check(mi.get_surface_override_material(0) == null and mi.get_surface_override_material(1) == null and bw._water_by_body.is_empty() and not bw._water_binding_errors.is_empty(), "shader rejects out-of-range 99")
		bw.dispose()
	var gd := base_doc.duplicate(true)
	for gn in gd.get("nodes", []):
		if str(gn.get("name", "")) == "c_0_1_LOD0_water":
			var prims: Array = gd["meshes"][int(gn["mesh"])]["primitives"]
			var m0 := int(prims[0]["material"])
			var m1 := int(prims[1]["material"])
			if m0 == m1:
				m1 = gd["materials"].size()
				gd["materials"].append(gd["materials"][m0].duplicate(true))
				prims[1]["material"] = m1
			gd["materials"][m0]["extras"]["ashfoxWater"]["bodyIndex"] = 0.0
			gd["materials"][m1]["extras"]["ashfoxWater"]["bodyIndex"] = 1.0
	var good: Array = open.call(encode_glb(gd, base_bin), StandardMaterial3D.new(), "two-body water")
	if good.is_empty(): return
	var gw: AshfoxRuntime.AshfoxWorldHandle = good[0]
	var gmi: MeshInstance3D = good[1]
	check(gmi != null, "two-body water mesh exists")
	if gmi != null:
		var n0 := gmi.get_active_material(0) as StandardMaterial3D
		var n1 := gmi.get_active_material(1) as StandardMaterial3D
		check(n0 != null and n1 != null and n0 != n1 and not n0.refraction_enabled and n1.refraction_enabled and gw._water_binding_errors.is_empty(), "native attach keeps distinct body 0 and 1")
		for mat_opt in [water_mat, null]:
			gw.set_water_material(mat_opt)
			var s0 := gmi.get_active_material(0) as ShaderMaterial
			var s1 := gmi.get_active_material(1) as ShaderMaterial
			check(s0 != null and s1 != null and (s0.get_shader_parameter("uWaterAbsorbCoeff") as Vector3).is_equal_approx(Vector3.ZERO) and (s1.get_shader_parameter("uWaterAbsorbCoeff") as Vector3).is_equal_approx(Vector3(0.5, 0.2, 0.1)), "shader rebind keeps distinct body 0 and 1")
	check(gw.unload_chunk(0, 1) and gw._water_by_body.is_empty() and gw._water_mat_refs.is_empty(), "unload clears two-body water caches")
	gw.dispose()

func _run() -> void:
	var cfg: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://chunk_import.json"))
	var runtime := AshfoxRuntime.new()
	root.add_child(runtime)
	var doc: Dictionary = cfg["manifest"]
	for cm in doc.get("chunks", []):
		cm.erase("giBinPath"); cm.erase("giBrickCount"); cm.erase("voxelGi")
	var world := runtime.load_world_from_dict(doc)
	var water_mat := ShaderMaterial.new()
	water_mat.shader = load("res://ashfox_world_water.gdshader") as Shader
	world.set_water_material(water_mat)

	var chunk_bytes := FileAccess.get_file_as_bytes("res://raw/chunk.glb")
	var chunk_res := AshfoxRuntime.AshfoxWorldChunkImport.import_glb(chunk_bytes)
	check(bool(chunk_res["ok"]) and chunk_res["node"] is Node3D, "import compiled chunk.glb")
	if bool(chunk_res["ok"]):
		var node: Node3D = chunk_res["node"]
		verify_chunk_refs(node, cfg["chunk"], "chunk")
		check(world.register_chunk(0, 1, node, PackedByteArray(), PackedByteArray(), PackedByteArray(), chunk_bytes), "register imported chunk")
		verify_registered(node, cfg["chunk"], "chunk")
		var w0 := node.find_child("c_0_1_LOD0_water", true, false) as MeshInstance3D
		check(w0 != null and w0.mesh != null and w0.mesh.get_surface_count() > 0, "water registered")
		if w0 != null and w0.mesh != null:
			var warr := w0.mesh.surface_get_arrays(0)
			var wsky: PackedFloat32Array = warr[Mesh.ARRAY_CUSTOM0]
			var saw_dry := false
			var saw_wet := false
			for val in wsky:
				if is_equal_approx(val, 0.0): saw_dry = true
				elif is_equal_approx(val, 1.0): saw_wet = true
			check(saw_dry and saw_wet, "water retains dry/wet sky exposure")
			check((warr[Mesh.ARRAY_TEX_UV2] as PackedVector2Array).size() > 0, "water retains UV2")

	var flora_bytes := FileAccess.get_file_as_bytes("res://raw/foliage_chunk.glb")
	var flora_res := AshfoxRuntime.AshfoxWorldChunkImport.import_glb(flora_bytes)
	check(bool(flora_res["ok"]) and flora_res["node"] is Node3D, "import compiled foliage_chunk.glb")
	if bool(flora_res["ok"]):
		var fnode: Node3D = flora_res["node"]
		verify_chunk_refs(fnode, cfg["foliage"], "foliage")
		var fworld := runtime.load_world_from_dict(cfg["manifest"].duplicate(true))
		check(fworld.register_chunk(0, 0, fnode, PackedByteArray(), PackedByteArray(), PackedByteArray(), flora_bytes), "register imported foliage chunk")
		verify_registered(fnode, cfg["foliage"], "foliage")
		var flora_mi := fnode.find_child("c_0_0_LOD0_flora", true, false) as MeshInstance3D
		var leaf_mi := fnode.find_child("c_0_0_LOD0_leaves", true, false) as MeshInstance3D
		check(flora_mi != null and flora_mi.get_active_material(0) is ShaderMaterial, "flora bound ShaderMaterial")
		check(leaf_mi != null and leaf_mi.get_active_material(0) is ShaderMaterial, "leaf bound ShaderMaterial")
		if flora_mi != null and flora_mi.mesh != null:
			check((flora_mi.mesh.surface_get_arrays(0)[Mesh.ARRAY_TEX_UV2] as PackedVector2Array).size() > 0, "flora retains UV2")
		if leaf_mi != null and leaf_mi.mesh != null:
			check((leaf_mi.mesh.surface_get_arrays(0)[Mesh.ARRAY_TEX_UV2] as PackedVector2Array).size() > 0, "leaf retains UV2")
		fworld.dispose()

	verify_water_body_identity(runtime, cfg, chunk_bytes, water_mat)
	verify_rejections(chunk_bytes)
	world.dispose()
	runtime.dispose()
	runtime.queue_free()
	await process_frame
	if failures == 0:
		print("ASHFOX_CHUNK_IMPORT_OK")
	quit(0 if failures == 0 else 1)
