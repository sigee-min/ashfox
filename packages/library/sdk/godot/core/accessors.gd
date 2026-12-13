	static func _unzigzag_byte(v: int) -> int:
		return (v >> 1) ^ (-(v & 1))

	static func decode_meshopt_attributes_v0(src: PackedByteArray, count: int, stride: int) -> PackedByteArray:
		if count <= 0 or stride <= 0 or src.size() < 1 + stride:
			return PackedByteArray()
		if (src[0] & 0xF0) != 0xA0 or (src[0] & 0x0F) != 0:
			return PackedByteArray()
		var block_size: int = mini(256, int(8192 / stride) & ~15)
		if block_size <= 0:
			return PackedByteArray()
		var dst := PackedByteArray()
		dst.resize(count * stride)
		var last := PackedByteArray()
		last.resize(stride)
		var end_off: int = src.size() - stride
		for i in range(stride):
			last[i] = src[end_off + i]
		var pos: int = 1
		var base: int = 0
		while base < count:
			var n: int = mini(block_size, count - base)
			var n_aligned: int = (n + 15) & ~15
			var h_bytes: int = ((n_aligned >> 4) + 3) >> 2
			for k in range(stride):
				var h_start: int = pos
				pos += h_bytes
				var prev: int = last[k]
				var g: int = 0
				while g < n_aligned:
					var g_idx: int = g >> 4
					var bits: int = (src[h_start + (g_idx >> 2)] >> ((g_idx & 3) * 2)) & 3
					var lim: int = mini(16, n - g)
					if bits == 0:
						for j in range(lim):
							dst[(base + g + j) * stride + k] = prev
					elif bits == 1:
						var pack: int = pos
						pos += 4
						for j in range(16):
							var d: int = (src[pack + (j >> 2)] >> (6 - (j & 3) * 2)) & 3
							if d == 3:
								d = src[pos]
								pos += 1
							prev = (prev + _unzigzag_byte(d)) & 0xFF
							if j < lim:
								dst[(base + g + j) * stride + k] = prev
					elif bits == 2:
						var pack2: int = pos
						pos += 8
						for j in range(16):
							var d2: int = (src[pack2 + (j >> 1)] >> (4 - (j & 1) * 4)) & 15
							if d2 == 15:
								d2 = src[pos]
								pos += 1
							prev = (prev + _unzigzag_byte(d2)) & 0xFF
							if j < lim:
								dst[(base + g + j) * stride + k] = prev
					else:
						for j in range(16):
							var d3: int = src[pos]
							pos += 1
							prev = (prev + _unzigzag_byte(d3)) & 0xFF
							if j < lim:
								dst[(base + g + j) * stride + k] = prev
					g += 16
				last[k] = prev
			base += block_size
		return dst

	static func _parse_glb_chunks(glb: PackedByteArray) -> Dictionary:
		if glb.size() < 20 or glb.decode_u32(0) != 0x46546C67 or glb.decode_u32(16) != 0x4E4F534A:
			return {}
		var json_len: int = glb.decode_u32(12)
		if json_len <= 0 or 20 + json_len > glb.size():
			return {}
		var parsed = JSON.parse_string(glb.slice(20, 20 + json_len).get_string_from_utf8())
		if not (parsed is Dictionary):
			return {}
		var bin_off: int = 20 + json_len
		var bin_chunk := PackedByteArray()
		if bin_off + 8 <= glb.size() and glb.decode_u32(bin_off + 4) == 0x004E4942:
			var bin_len: int = glb.decode_u32(bin_off)
			if bin_off + 8 + bin_len <= glb.size():
				bin_chunk = glb.slice(bin_off + 8, bin_off + 8 + bin_len)
		return {"doc": parsed, "bin": bin_chunk}

	static func _read_attribute_accessor(doc: Dictionary, bin_chunk: PackedByteArray, acc_idx: int, components: int, unit: bool) -> PackedFloat32Array:
		var accessors: Array = doc.get("accessors", [])
		var views: Array = doc.get("bufferViews", [])
		if acc_idx < 0 or acc_idx >= accessors.size():
			return PackedFloat32Array()
		var acc: Dictionary = accessors[acc_idx]
		var bv_idx: int = int(acc.get("bufferView", -1))
		var count: int = int(acc.get("count", 0))
		if bv_idx < 0 or bv_idx >= views.size() or count <= 0:
			return PackedFloat32Array()
		var bv: Dictionary = views[bv_idx]
		var raw: PackedByteArray = PackedByteArray()
		var stride: int = int(bv.get("byteStride", 0))
		var exts: Dictionary = bv.get("extensions", {})
		if exts.has("EXT_meshopt_compression"):
			var mo: Dictionary = exts["EXT_meshopt_compression"]
			if str(mo.get("mode", "")) != "ATTRIBUTES":
				return PackedFloat32Array()
			var mo_off: int = int(mo.get("byteOffset", 0))
			var mo_len: int = int(mo.get("byteLength", 0))
			var mo_stride: int = int(mo.get("byteStride", 4))
			var mo_cnt: int = int(mo.get("count", count))
			if mo_off < 0 or mo_off + mo_len > bin_chunk.size():
				return PackedFloat32Array()
			raw = decode_meshopt_attributes_v0(bin_chunk.slice(mo_off, mo_off + mo_len), mo_cnt, mo_stride)
			stride = mo_stride
		else:
			var bv_off: int = int(bv.get("byteOffset", 0))
			var bv_len: int = int(bv.get("byteLength", 0))
			if bv_off < 0 or bv_off + bv_len > bin_chunk.size():
				return PackedFloat32Array()
			raw = bin_chunk.slice(bv_off, bv_off + bv_len)
		var comp_type: int = int(acc.get("componentType", 5126))
		var normalized: bool = bool(acc.get("normalized", false))
		var acc_off: int = int(acc.get("byteOffset", 0))
		var elem_bytes: int = 1 if comp_type == 5121 else (2 if comp_type == 5123 else 4)
		if stride <= 0:
			stride = elem_bytes * components
		var out := PackedFloat32Array()
		out.resize(count * components)
		for i in range(count):
			for c in range(components):
				var off: int = acc_off + i * stride + c * elem_bytes
				if off + elem_bytes > raw.size():
					return PackedFloat32Array()
				var value: float
				if comp_type == 5121:
					value = float(raw[off]) / 255.0 if normalized else float(raw[off])
				elif comp_type == 5123:
					var u16: int = raw.decode_u16(off)
					value = float(u16) / 65535.0 if normalized else float(u16)
				else:
					value = raw.decode_float(off)
				out[i * components + c] = clampf(value, 0.0, 1.0) if unit else value
		return out
