class AshfoxWorldChunkImport:
	const SUPPORTED_REQUIRED_EXTENSIONS := [
		"KHR_mesh_quantization",
		"EXT_meshopt_compression",
		"KHR_texture_transform",
	]

	static func _fail(msg: String, root: Node = null) -> Dictionary:
		if root != null and is_instance_valid(root):
			root.free()
		return {"ok": false, "node": null, "error": msg}

	static func _finite_vec(raw: Variant, expected: int) -> PackedFloat64Array:
		var out := PackedFloat64Array()
		if not raw is Array or (raw as Array).size() != expected:
			return out
		var arr: Array = raw
		out.resize(expected)
		for i in range(expected):
			var v: Variant = arr[i]
			if not AshfoxWorldWire._is_num(v):
				return PackedFloat64Array()
			out[i] = float(v)
		return out

	static func _validate_extensions(doc: Dictionary) -> String:
		if not doc.has("extensionsRequired"):
			return ""
		var req: Variant = doc.get("extensionsRequired")
		if not req is Array:
			return "extensionsRequired must be an array"
		for item in req:
			if typeof(item) != TYPE_STRING or not SUPPORTED_REQUIRED_EXTENSIONS.has(String(item)):
				return "Unsupported required glTF extension: %s" % str(item)
		return ""

	static func _validate_buffer_views(doc: Dictionary) -> String:
		var bvs: Variant = doc.get("bufferViews", [])
		if not bvs is Array:
			return "bufferViews must be an array"
		for bv in bvs:
			if not bv is Dictionary:
				return "bufferView entry must be an object"
			var exts: Variant = (bv as Dictionary).get("extensions", {})
			if not exts is Dictionary:
				return "bufferView extensions must be an object"
			if (exts as Dictionary).has("EXT_meshopt_compression"):
				var mo: Variant = (exts as Dictionary)["EXT_meshopt_compression"]
				if not mo is Dictionary:
					return "EXT_meshopt_compression must be an object"
				var mode: Variant = (mo as Dictionary).get("mode")
				if mode != "ATTRIBUTES" and mode != "TRIANGLES":
					return "Unsupported EXT_meshopt_compression mode: %s" % str(mode)
				if (mo as Dictionary).get("filter", "NONE") != "NONE":
					return "Unsupported EXT_meshopt_compression filter: %s" % str((mo as Dictionary).get("filter"))
		return ""

	static func _validate_doc(doc: Dictionary) -> String:
		var asset: Variant = doc.get("asset")
		if not asset is Dictionary or String((asset as Dictionary).get("version", "")) != "2.0":
			return "glTF asset.version must be 2.0"
		var ext_err := _validate_extensions(doc)
		if not ext_err.is_empty():
			return ext_err
		var bv_err := _validate_buffer_views(doc)
		if not bv_err.is_empty():
			return bv_err
		for key in ["nodes", "scenes", "meshes", "accessors", "materials", "textures", "images", "samplers"]:
			if doc.has(key) and not doc[key] is Array:
				return "glTF %s must be an array" % key
		if not doc.has("nodes") or (doc["nodes"] as Array).is_empty():
			return "glTF document has no nodes"
		return ""

	static func _node_transform(gn: Dictionary) -> Dictionary:
		var has_mat := gn.has("matrix")
		var has_trs := gn.has("translation") or gn.has("rotation") or gn.has("scale")
		if has_mat and has_trs:
			return {"ok": false, "error": "node mixes matrix with TRS transform"}
		if has_mat:
			var m := _finite_vec(gn["matrix"], 16)
			if m.is_empty():
				return {"ok": false, "error": "invalid node matrix"}
			var basis := Basis(
				Vector3(m[0], m[1], m[2]),
				Vector3(m[4], m[5], m[6]),
				Vector3(m[8], m[9], m[10])
			)
			return {"ok": true, "xform": Transform3D(basis, Vector3(m[12], m[13], m[14]))}
		var t := Vector3.ZERO
		if gn.has("translation"):
			var tv := _finite_vec(gn["translation"], 3)
			if tv.is_empty():
				return {"ok": false, "error": "invalid node translation"}
			t = Vector3(tv[0], tv[1], tv[2])
		var q := Quaternion.IDENTITY
		if gn.has("rotation"):
			var rv := _finite_vec(gn["rotation"], 4)
			if rv.is_empty():
				return {"ok": false, "error": "invalid node rotation"}
			q = Quaternion(rv[0], rv[1], rv[2], rv[3])
			if q.length_squared() <= 1e-12:
				return {"ok": false, "error": "zero-length node rotation"}
			q = q.normalized()
		var s := Vector3.ONE
		if gn.has("scale"):
			var sv := _finite_vec(gn["scale"], 3)
			if sv.is_empty():
				return {"ok": false, "error": "invalid node scale"}
			s = Vector3(sv[0], sv[1], sv[2])
		return {"ok": true, "xform": Transform3D(Basis(q).scaled_local(s), t)}

	static func _all_finite(vals: PackedFloat32Array) -> bool:
		for v in vals:
			if not is_finite(v):
				return false
		return true

	static func _safe_rel_path(uri: String) -> bool:
		if uri.is_empty() or uri.contains("://") or uri.begins_with("/") or uri.begins_with("\\"):
			return false
		for part in uri.replace("\\", "/").split("/"):
			if part == "..":
				return false
		return true

	static func _load_texture(doc: Dictionary, bin_chunk: PackedByteArray, base_dir: String, tex_idx: int, tex_cache: Dictionary) -> Texture2D:
		if tex_cache.has(tex_idx):
			return tex_cache[tex_idx] as Texture2D
		var textures: Array = doc.get("textures", [])
		var images: Array = doc.get("images", [])
		if tex_idx < 0 or tex_idx >= textures.size() or not textures[tex_idx] is Dictionary:
			return null
		var src_idx := AshfoxWorldBatch._index((textures[tex_idx] as Dictionary).get("source"))
		if src_idx < 0 or src_idx >= images.size() or not images[src_idx] is Dictionary:
			return null
		var im: Dictionary = images[src_idx]
		var img := Image.new()
		var mime := String(im.get("mimeType", ""))
		var loaded := false
		if im.has("bufferView"):
			var bv_idx := AshfoxWorldBatch._index(im["bufferView"])
			var bvs: Array = doc.get("bufferViews", [])
			if bv_idx >= 0 and bv_idx < bvs.size() and bvs[bv_idx] is Dictionary:
				var bv: Dictionary = bvs[bv_idx]
				var off := AshfoxWorldBatch._index(bv.get("byteOffset", 0))
				var length := AshfoxWorldBatch._index(bv.get("byteLength"))
				if off >= 0 and length > 0 and off + length <= bin_chunk.size() and AshfoxWorldBatch._index(bv.get("buffer")) == 0:
					var slice := bin_chunk.slice(off, off + length)
					var err := img.load_jpg_from_buffer(slice) if mime == "image/jpeg" else img.load_png_from_buffer(slice)
					loaded = err == OK
		elif im.has("uri") and not base_dir.is_empty():
			var uri := String(im["uri"])
			if _safe_rel_path(uri):
				var full := base_dir.path_join(uri)
				if FileAccess.file_exists(full):
					loaded = img.load(full) == OK
		if not loaded:
			return null
		var tex := ImageTexture.create_from_image(img)
		tex_cache[tex_idx] = tex
		return tex

	static func _tex_info(obj: Dictionary, key: String) -> Dictionary:
		var val: Variant = obj.get(key)
		return val as Dictionary if val is Dictionary else {}

	static func _apply_uv_transform(mat: StandardMaterial3D, info: Dictionary) -> void:
		var exts: Variant = info.get("extensions")
		if not exts is Dictionary:
			return
		var tx: Variant = (exts as Dictionary).get("KHR_texture_transform")
		if not tx is Dictionary:
			return
		var off := _finite_vec((tx as Dictionary).get("offset", [0.0, 0.0]), 2)
		var sc := _finite_vec((tx as Dictionary).get("scale", [1.0, 1.0]), 2)
		if not off.is_empty():
			mat.uv1_offset = Vector3(float(off[0]), float(off[1]), 0.0)
		if not sc.is_empty():
			mat.uv1_scale = Vector3(float(sc[0]), float(sc[1]), 1.0)

	static func _build_material(doc: Dictionary, bin_chunk: PackedByteArray, base_dir: String, mat_idx: int, mat_cache: Dictionary, tex_cache: Dictionary) -> Dictionary:
		if mat_cache.has(mat_idx):
			return {"ok": true, "mat": mat_cache[mat_idx]}
		var materials: Array = doc.get("materials", [])
		if mat_idx < 0 or mat_idx >= materials.size() or not materials[mat_idx] is Dictionary:
			return {"ok": false, "error": "invalid material index %d" % mat_idx}
		var gm: Dictionary = materials[mat_idx]
		var mat := StandardMaterial3D.new()
		mat.resource_name = String(gm.get("name", ""))
		var pbr: Dictionary = _tex_info(gm, "pbrMetallicRoughness")
		var factor := _finite_vec(pbr.get("baseColorFactor", [1.0, 1.0, 1.0, 1.0]), 4)
		if not factor.is_empty():
			mat.albedo_color = Color(float(factor[0]), float(factor[1]), float(factor[2]), float(factor[3]))
		mat.metallic = float(pbr.get("metallicFactor", 1.0)) if AshfoxWorldWire._is_num(pbr.get("metallicFactor", 1.0)) else 1.0
		mat.roughness = float(pbr.get("roughnessFactor", 1.0)) if AshfoxWorldWire._is_num(pbr.get("roughnessFactor", 1.0)) else 1.0
		var base_info := _tex_info(pbr, "baseColorTexture")
		var norm_info := _tex_info(gm, "normalTexture")
		var mr_info := _tex_info(pbr, "metallicRoughnessTexture")
		var occ_info := _tex_info(gm, "occlusionTexture")
		var em_info := _tex_info(gm, "emissiveTexture")
		if base_info.has("index"):
			var bidx := AshfoxWorldBatch._index(base_info["index"])
			if bidx >= 0:
				mat.albedo_texture = _load_texture(doc, bin_chunk, base_dir, bidx, tex_cache)
		if mr_info.has("index"):
			var mr_idx := AshfoxWorldBatch._index(mr_info["index"])
			if mr_idx >= 0:
				var mr_tex := _load_texture(doc, bin_chunk, base_dir, mr_idx, tex_cache)
				if mr_tex != null:
					mat.metallic_texture = mr_tex
					mat.metallic_texture_channel = BaseMaterial3D.TEXTURE_CHANNEL_BLUE
					mat.roughness_texture = mr_tex
					mat.roughness_texture_channel = BaseMaterial3D.TEXTURE_CHANNEL_GREEN
		if norm_info.has("index"):
			var nidx := AshfoxWorldBatch._index(norm_info["index"])
			if nidx >= 0:
				var ntex := _load_texture(doc, bin_chunk, base_dir, nidx, tex_cache)
				if ntex != null:
					mat.normal_enabled = true
					mat.normal_texture = ntex
					mat.normal_scale = float(norm_info.get("scale", 1.0))
		if occ_info.has("index"):
			var oidx := AshfoxWorldBatch._index(occ_info["index"])
			if oidx >= 0:
				var otex := _load_texture(doc, bin_chunk, base_dir, oidx, tex_cache)
				if otex != null:
					mat.ao_enabled = true
					mat.ao_texture = otex
					mat.ao_light_affect = float(occ_info.get("strength", 1.0))
					mat.ao_on_uv2 = AshfoxWorldBatch._index(occ_info.get("texCoord", 0)) == 1
		if gm.has("emissiveFactor") or em_info.has("index"):
			var ef := _finite_vec(gm.get("emissiveFactor", [0.0, 0.0, 0.0]), 3)
			if not ef.is_empty():
				mat.emission_enabled = true
				mat.emission = Color(float(ef[0]), float(ef[1]), float(ef[2]))
			if em_info.has("index"):
				var eidx := AshfoxWorldBatch._index(em_info["index"])
				if eidx >= 0:
					mat.emission_texture = _load_texture(doc, bin_chunk, base_dir, eidx, tex_cache)
		var alpha_mode := String(gm.get("alphaMode", "OPAQUE"))
		if alpha_mode == "MASK":
			mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
			mat.alpha_scissor_threshold = float(gm.get("alphaCutoff", 0.5))
		elif alpha_mode == "BLEND":
			mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		if bool(gm.get("doubleSided", false)):
			mat.cull_mode = BaseMaterial3D.CULL_DISABLED
		var extras: Variant = gm.get("extras")
		var is_terrain_array: bool = extras is Dictionary and (extras as Dictionary).has("ashfoxTerrainArray")
		if not is_terrain_array:
			if base_info.has("extensions"):
				_apply_uv_transform(mat, base_info)
			elif norm_info.has("extensions"):
				_apply_uv_transform(mat, norm_info)
		mat_cache[mat_idx] = mat
		return {"ok": true, "mat": mat}

	static func _decode_primitive_arrays(doc: Dictionary, bin_chunk: PackedByteArray, prim: Dictionary, views: Dictionary) -> Dictionary:
		if AshfoxWorldBatch._index(prim.get("mode", 4)) != 4:
			return {"ok": false, "error": "Unsupported primitive mode: %s" % str(prim.get("mode"))}
		var attrs: Variant = prim.get("attributes")
		if not attrs is Dictionary or not (attrs as Dictionary).has("POSITION"):
			return {"ok": false, "error": "Primitive missing POSITION attribute"}
		var attr_map: Dictionary = attrs
		var pos_f := AshfoxWorldBatch._read_attribute_accessor(doc, bin_chunk, attr_map["POSITION"], 3, false, -1, views)
		if pos_f.is_empty() or pos_f.size() % 3 != 0 or not _all_finite(pos_f):
			return {"ok": false, "error": "Invalid POSITION accessor"}
		var vcount: int = int(pos_f.size() / 3)
		var arrays := []
		arrays.resize(Mesh.ARRAY_MAX)
		var verts := PackedVector3Array()
		verts.resize(vcount)
		for i in range(vcount):
			var j := i * 3
			verts[i] = Vector3(pos_f[j], pos_f[j + 1], pos_f[j + 2])
		arrays[Mesh.ARRAY_VERTEX] = verts
		if attr_map.has("NORMAL"):
			var norm_f := AshfoxWorldBatch._read_attribute_accessor(doc, bin_chunk, attr_map["NORMAL"], 3, false, vcount, views)
			if norm_f.size() != vcount * 3 or not _all_finite(norm_f):
				return {"ok": false, "error": "Invalid NORMAL accessor"}
			var norms := PackedVector3Array()
			norms.resize(vcount)
			for i in range(vcount):
				var j := i * 3
				var nv := Vector3(norm_f[j], norm_f[j + 1], norm_f[j + 2])
				norms[i] = nv.normalized() if nv.length_squared() > 1e-12 else Vector3.UP
			arrays[Mesh.ARRAY_NORMAL] = norms
		if attr_map.has("TANGENT"):
			if not attr_map.has("NORMAL"):
				return {"ok": false, "error": "TANGENT attribute requires NORMAL"}
			var tan_f := AshfoxWorldBatch._read_attribute_accessor(doc, bin_chunk, attr_map["TANGENT"], 4, false, vcount, views)
			if tan_f.size() != vcount * 4 or not _all_finite(tan_f):
				return {"ok": false, "error": "Invalid TANGENT accessor"}
			arrays[Mesh.ARRAY_TANGENT] = tan_f
		if attr_map.has("TEXCOORD_0"):
			var uv_f := AshfoxWorldBatch._read_attribute_accessor(doc, bin_chunk, attr_map["TEXCOORD_0"], 2, false, vcount, views)
			if uv_f.size() != vcount * 2 or not _all_finite(uv_f):
				return {"ok": false, "error": "Invalid TEXCOORD_0 accessor"}
			var uvs := PackedVector2Array()
			uvs.resize(vcount)
			for i in range(vcount):
				uvs[i] = Vector2(uv_f[i * 2], uv_f[i * 2 + 1])
			arrays[Mesh.ARRAY_TEX_UV] = uvs
		if attr_map.has("TEXCOORD_1"):
			var uv2_f := AshfoxWorldBatch._read_attribute_accessor(doc, bin_chunk, attr_map["TEXCOORD_1"], 2, false, vcount, views)
			if uv2_f.size() != vcount * 2 or not _all_finite(uv2_f):
				return {"ok": false, "error": "Invalid TEXCOORD_1 accessor"}
			var uv2s := PackedVector2Array()
			uv2s.resize(vcount)
			for i in range(vcount):
				uv2s[i] = Vector2(uv2_f[i * 2], uv2_f[i * 2 + 1])
			arrays[Mesh.ARRAY_TEX_UV2] = uv2s
		if attr_map.has("COLOR_0"):
			var acc_idx := AshfoxWorldBatch._index(attr_map["COLOR_0"])
			var accessors: Array = doc.get("accessors", [])
			if acc_idx < 0 or acc_idx >= accessors.size() or not accessors[acc_idx] is Dictionary:
				return {"ok": false, "error": "Invalid COLOR_0 accessor index"}
			var c_type := String((accessors[acc_idx] as Dictionary).get("type", ""))
			var comps := 4 if c_type == "VEC4" else (3 if c_type == "VEC3" else 0)
			if comps == 0:
				return {"ok": false, "error": "Invalid COLOR_0 accessor type"}
			var col_f := AshfoxWorldBatch._read_attribute_accessor(doc, bin_chunk, acc_idx, comps, true, vcount, views)
			if col_f.size() != vcount * comps or not _all_finite(col_f):
				return {"ok": false, "error": "Invalid COLOR_0 accessor"}
			var cols := PackedColorArray()
			cols.resize(vcount)
			for i in range(vcount):
				var j := i * comps
				cols[i] = Color(col_f[j], col_f[j + 1], col_f[j + 2], col_f[j + 3] if comps == 4 else 1.0)
			arrays[Mesh.ARRAY_COLOR] = cols
		if prim.has("indices"):
			var indices := AshfoxWorldBatch._read_index_accessor(doc, bin_chunk, prim["indices"], vcount, views)
			if indices.is_empty() or indices.size() % 3 != 0:
				return {"ok": false, "error": "Invalid or out-of-range TRIANGLES indices"}
			arrays[Mesh.ARRAY_INDEX] = indices
		elif vcount % 3 != 0:
			return {"ok": false, "error": "Non-indexed TRIANGLES vertex count must be divisible by 3"}
		return {"ok": true, "arrays": arrays}

	static func _build_mesh(doc: Dictionary, bin_chunk: PackedByteArray, base_dir: String, mesh_idx: int, views: Dictionary, mesh_cache: Dictionary, mat_cache: Dictionary, tex_cache: Dictionary) -> Dictionary:
		if mesh_cache.has(mesh_idx):
			return {"ok": true, "mesh": mesh_cache[mesh_idx]}
		var meshes: Array = doc.get("meshes", [])
		if mesh_idx < 0 or mesh_idx >= meshes.size() or not meshes[mesh_idx] is Dictionary:
			return {"ok": false, "error": "invalid mesh index %d" % mesh_idx}
		var gm: Dictionary = meshes[mesh_idx]
		var prims: Variant = gm.get("primitives")
		if not prims is Array or (prims as Array).is_empty():
			return {"ok": false, "error": "mesh %d has no primitives" % mesh_idx}
		var mesh := ArrayMesh.new()
		mesh.resource_name = String(gm.get("name", ""))
		var prim_arr: Array = prims
		for s in range(prim_arr.size()):
			var pv: Variant = prim_arr[s]
			if not pv is Dictionary:
				return {"ok": false, "error": "mesh %d primitive %d must be an object" % [mesh_idx, s]}
			var prim: Dictionary = pv
			var decoded := _decode_primitive_arrays(doc, bin_chunk, prim, views)
			if not bool(decoded["ok"]):
				return decoded
			mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, decoded["arrays"], [], {}, 0)
			if prim.has("material"):
				var mat_idx := AshfoxWorldBatch._index(prim["material"])
				var mat_res := _build_material(doc, bin_chunk, base_dir, mat_idx, mat_cache, tex_cache)
				if not bool(mat_res["ok"]):
					return mat_res
				mesh.surface_set_material(s, mat_res["mat"] as Material)
		mesh_cache[mesh_idx] = mesh
		return {"ok": true, "mesh": mesh}

	static func _build_node(doc: Dictionary, bin_chunk: PackedByteArray, base_dir: String, node_idx: int, visited: Dictionary, views: Dictionary, mesh_cache: Dictionary, mat_cache: Dictionary, tex_cache: Dictionary) -> Dictionary:
		var gltf_nodes: Array = doc["nodes"]
		if node_idx < 0 or node_idx >= gltf_nodes.size() or not gltf_nodes[node_idx] is Dictionary:
			return {"ok": false, "error": "invalid node index %d" % node_idx}
		if visited.has(node_idx):
			return {"ok": false, "error": "cyclic node hierarchy at index %d" % node_idx}
		visited[node_idx] = true
		var gn: Dictionary = gltf_nodes[node_idx]
		var xf_res := _node_transform(gn)
		if not bool(xf_res["ok"]):
			return xf_res
		var node: Node3D
		if gn.has("mesh"):
			var mesh_idx := AshfoxWorldBatch._index(gn["mesh"])
			var mesh_res := _build_mesh(doc, bin_chunk, base_dir, mesh_idx, views, mesh_cache, mat_cache, tex_cache)
			if not bool(mesh_res["ok"]):
				return mesh_res
			var mi := MeshInstance3D.new()
			mi.mesh = mesh_res["mesh"] as ArrayMesh
			node = mi
		else:
			node = Node3D.new()
		node.name = String(gn.get("name", ""))
		node.transform = xf_res["xform"] as Transform3D
		if gn.has("extras"):
			node.set_meta("extras", gn["extras"])
		var children: Variant = gn.get("children", [])
		if not children is Array:
			return _fail("node %d children must be an array" % node_idx, node)
		for ci_raw in children:
			var ci := AshfoxWorldBatch._index(ci_raw)
			var child_res := _build_node(doc, bin_chunk, base_dir, ci, visited, views, mesh_cache, mat_cache, tex_cache)
			if not bool(child_res["ok"]):
				return _fail(String(child_res["error"]), node)
			node.add_child(child_res["node"] as Node3D)
		return {"ok": true, "node": node}

	static func import_glb(glb: PackedByteArray, base_dir: String = "") -> Dictionary:
		var parsed := AshfoxWorldBatch._parse_glb_chunks(glb)
		if parsed.is_empty():
			return _fail("Invalid GLB container")
		var doc: Dictionary = parsed["doc"]
		var doc_err := _validate_doc(doc)
		if not doc_err.is_empty():
			return _fail(doc_err)
		var bin_chunk := glb.slice(parsed.bin_start, parsed.bin_end)
		var root_indices: Array = []
		var scenes: Array = doc.get("scenes", [])
		if doc.has("scenes") and scenes.is_empty():
			return _fail("glTF scenes array is empty")
		if not scenes.is_empty():
			var si := AshfoxWorldBatch._index(doc.get("scene", 0))
			if si < 0 or si >= scenes.size() or not scenes[si] is Dictionary:
				return _fail("Invalid default scene index")
			var sn: Variant = (scenes[si] as Dictionary).get("nodes", [])
			if not sn is Array or (sn as Array).is_empty():
				return _fail("Default scene has no root nodes")
			root_indices = sn as Array
		else:
			root_indices = [0]
		var views := {}
		var mesh_cache := {}
		var mat_cache := {}
		var tex_cache := {}
		var visited := {}
		if root_indices.size() == 1:
			var single := _build_node(doc, bin_chunk, base_dir, AshfoxWorldBatch._index(root_indices[0]), visited, views, mesh_cache, mat_cache, tex_cache)
			if not bool(single["ok"]):
				return _fail(String(single["error"]))
			return {"ok": true, "node": single["node"], "error": ""}
		var container := Node3D.new()
		for ri_raw in root_indices:
			var child_res := _build_node(doc, bin_chunk, base_dir, AshfoxWorldBatch._index(ri_raw), visited, views, mesh_cache, mat_cache, tex_cache)
			if not bool(child_res["ok"]):
				return _fail(String(child_res["error"]), container)
			container.add_child(child_res["node"] as Node3D)
		return {"ok": true, "node": container, "error": ""}

	static func import_glb_file(path: String, base_dir: String = "") -> Dictionary:
		if path.is_empty() or not FileAccess.file_exists(path):
			return _fail("Chunk GLB file not found: %s" % path)
		var bytes := FileAccess.get_file_as_bytes(path)
		if bytes.is_empty():
			return _fail("Chunk GLB file is empty or unreadable: %s" % path)
		return import_glb(bytes, base_dir if not base_dir.is_empty() else path.get_base_dir())
