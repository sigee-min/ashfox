	static func _unzigzag_byte(v: int) -> int:
		return (v >> 1) ^ (-(v & 1))

	const MAX_VIEW_BYTES := @VIEW_BYTES@

	# Decode one 16-byte group. The last stride bytes seed the predictors.
	static func _decode_group(src: PackedByteArray, pos: int, bits: int, dst: PackedByteArray, start: int, stride: int, last: PackedByteArray, k: int) -> int:
		var end := src.size() - maxi(32, stride)
		var pack := pos
		var width := 2 if bits == 1 else 4
		var mask := (1 << width) - 1
		if bits == 1 or bits == 2:
			pos += width * 2
			if pos > end:
				return -1
		var prev := last[k]
		for j in range(16):
			var d := 0
			if bits == 1 or bits == 2:
				var bit := j * width
				d = (src[pack + (bit >> 3)] >> (8 - width - (bit & 7))) & mask
			if bits == 3 or d == mask:
				if pos >= end:
					return -1
				d = src[pos]
				pos += 1
			prev = (prev + _unzigzag_byte(d)) & 0xFF
			var off := (start + j) * stride + k
			if off < dst.size():
				dst[off] = prev
		last[k] = prev
		return pos

	static func _meshopt_block_size(stride: int) -> int:
		return mini(256, int(8192 / stride) & ~15)

	static func _meshopt_min_bytes(count: int, stride: int) -> int:
		var block_size := _meshopt_block_size(stride)
		var headers := int(count / block_size) * ((block_size + 63) >> 6)
		headers += ((count % block_size) + 63) >> 6
		return 1 + maxi(32, stride) + headers * stride

	static func decode_meshopt_attributes_v0(src: PackedByteArray, count: int, stride: int) -> PackedByteArray:
		if stride <= 0 or stride > 256 or stride % 4 != 0 or count <= 0 or count > MAX_VIEW_BYTES / stride:
			return PackedByteArray()
		if src.size() < 1 + stride or src[0] != 0xA0:
			return PackedByteArray()
		var block_size: int = _meshopt_block_size(stride)
		var dst := PackedByteArray()
		if dst.resize(count * stride) != OK:
			return PackedByteArray()
		var last := src.slice(src.size() - stride)
		var pos := 1
		for base in range(0, count, block_size):
			var n := mini(block_size, count - base)
			var h_bytes := (n + 63) >> 6
			for k in range(stride):
				var h_start := pos
				pos += h_bytes
				if pos > src.size() - maxi(32, stride):
					return PackedByteArray()
				for g in range(0, n, 16):
					var bits := (src[h_start + (g >> 6)] >> (((g >> 4) & 3) * 2)) & 3
					pos = _decode_group(src, pos, bits, dst, base + g, stride, last, k)
					if pos < 0:
						return PackedByteArray()
		return dst if pos == src.size() - maxi(32, stride) else PackedByteArray()

	static func _read_leb128(src: PackedByteArray, cursor: PackedInt32Array, limit: int) -> int:
		var pos := cursor[0]
		var value := 0
		for shift in range(0, 35, 7):
			if pos >= limit:
				return -1
			var b := src[pos]
			pos += 1
			if shift == 28 and b > 0x0F:
				return -1
			value |= (b & 0x7F) << shift
			if b < 0x80:
				cursor[0] = pos
				return value
		return -1

	static func decode_meshopt_triangles_v1(src: PackedByteArray, count: int, stride: int) -> PackedByteArray:
		if (stride != 2 and stride != 4) or count <= 0 or count % 3 != 0 or count > MAX_VIEW_BYTES / stride:
			return PackedByteArray()
		var tri_count: int = int(count / 3)
		if src.size() < 17 + tri_count or src[0] != 0xE1:
			return PackedByteArray()
		var dst := PackedByteArray()
		if dst.resize(count * stride) != OK:
			return PackedByteArray()
		var codeaux := src.size() - 16
		var cursor := PackedInt32Array([1 + tri_count])
		var ef := PackedInt64Array()
		ef.resize(32)
		var vf := PackedInt64Array()
		vf.resize(16)
		var e_head := 0
		var v_head := 0
		var next_idx := 0
		var last_idx := 0
		var dst_off := 0
		var delta_v := 0
		for i in range(tri_count):
			var code := src[1 + i]
			var b0 := code >> 4
			var b1 := code & 15
			var a := 0
			var b := 0
			var c := 0
			if b0 < 15:
				a = ef[(e_head + (b0 << 1)) & 31]
				b = ef[(e_head + (b0 << 1) + 1) & 31]
				if b1 == 0:
					c = next_idx
					next_idx = (next_idx + 1) & 0xFFFFFFFF
					v_head = (v_head - 1) & 15
					vf[v_head] = c
				elif b1 < 13:
					c = vf[(v_head + b1) & 15]
				elif b1 == 13:
					last_idx = (last_idx - 1) & 0xFFFFFFFF
					c = last_idx
					v_head = (v_head - 1) & 15
					vf[v_head] = c
				elif b1 == 14:
					last_idx = (last_idx + 1) & 0xFFFFFFFF
					c = last_idx
					v_head = (v_head - 1) & 15
					vf[v_head] = c
				else:
					delta_v = _read_leb128(src, cursor, codeaux)
					if delta_v < 0:
						return PackedByteArray()
					last_idx = (last_idx + _unzigzag_byte(delta_v)) & 0xFFFFFFFF
					c = last_idx
					v_head = (v_head - 1) & 15
					vf[v_head] = c
				e_head = (e_head - 1) & 31
				ef[e_head] = b
				e_head = (e_head - 1) & 31
				ef[e_head] = c
				e_head = (e_head - 1) & 31
				ef[e_head] = c
				e_head = (e_head - 1) & 31
				ef[e_head] = a
			else:
				var e := 0
				var z := 0
				var w := 0
				if b1 < 14:
					e = src[codeaux + b1]
					z = e >> 4
					w = e & 15
					a = next_idx
					next_idx = (next_idx + 1) & 0xFFFFFFFF
					if z == 0:
						b = next_idx
						next_idx = (next_idx + 1) & 0xFFFFFFFF
					else:
						b = vf[(v_head + z - 1) & 15]
					if w == 0:
						c = next_idx
						next_idx = (next_idx + 1) & 0xFFFFFFFF
					else:
						c = vf[(v_head + w - 1) & 15]
					v_head = (v_head - 1) & 15
					vf[v_head] = a
					if z == 0:
						v_head = (v_head - 1) & 15
						vf[v_head] = b
					if w == 0:
						v_head = (v_head - 1) & 15
						vf[v_head] = c
				else:
					if cursor[0] >= codeaux:
						return PackedByteArray()
					e = src[cursor[0]]
					cursor[0] += 1
					if e == 0:
						next_idx = 0
					z = e >> 4
					w = e & 15
					if b1 == 14:
						a = next_idx
						next_idx = (next_idx + 1) & 0xFFFFFFFF
					else:
						delta_v = _read_leb128(src, cursor, codeaux)
						if delta_v < 0:
							return PackedByteArray()
						last_idx = (last_idx + _unzigzag_byte(delta_v)) & 0xFFFFFFFF
						a = last_idx
					if z == 0:
						b = next_idx
						next_idx = (next_idx + 1) & 0xFFFFFFFF
					elif z == 15:
						delta_v = _read_leb128(src, cursor, codeaux)
						if delta_v < 0:
							return PackedByteArray()
						last_idx = (last_idx + _unzigzag_byte(delta_v)) & 0xFFFFFFFF
						b = last_idx
					else:
						b = vf[(v_head + z - 1) & 15]
					if w == 0:
						c = next_idx
						next_idx = (next_idx + 1) & 0xFFFFFFFF
					elif w == 15:
						delta_v = _read_leb128(src, cursor, codeaux)
						if delta_v < 0:
							return PackedByteArray()
						last_idx = (last_idx + _unzigzag_byte(delta_v)) & 0xFFFFFFFF
						c = last_idx
					else:
						c = vf[(v_head + w - 1) & 15]
					v_head = (v_head - 1) & 15
					vf[v_head] = a
					if z == 0 or z == 15:
						v_head = (v_head - 1) & 15
						vf[v_head] = b
					if w == 0 or w == 15:
						v_head = (v_head - 1) & 15
						vf[v_head] = c
				e_head = (e_head - 1) & 31
				ef[e_head] = a
				e_head = (e_head - 1) & 31
				ef[e_head] = b
				e_head = (e_head - 1) & 31
				ef[e_head] = b
				e_head = (e_head - 1) & 31
				ef[e_head] = c
				e_head = (e_head - 1) & 31
				ef[e_head] = c
				e_head = (e_head - 1) & 31
				ef[e_head] = a
			if stride == 2:
				if a > 0xFFFF or b > 0xFFFF or c > 0xFFFF:
					return PackedByteArray()
				dst.encode_u16(dst_off, a)
				dst.encode_u16(dst_off + 2, b)
				dst.encode_u16(dst_off + 4, c)
				dst_off += 6
			else:
				dst.encode_u32(dst_off, a)
				dst.encode_u32(dst_off + 4, b)
				dst.encode_u32(dst_off + 8, c)
				dst_off += 12
		return dst if cursor[0] == codeaux else PackedByteArray()

	static func _parse_glb_chunks(glb: PackedByteArray) -> Dictionary:
		if glb.size() < 20 or glb.decode_u32(0) != 0x46546C67 or glb.decode_u32(16) != 0x4E4F534A:
			return {}
		if glb.decode_u32(4) != 2 or glb.decode_u32(8) != glb.size():
			return {}
		var json_end := 20 + glb.decode_u32(12)
		if json_end <= 20 or json_end > glb.size() or json_end % 4 != 0:
			return {}
		var offset := json_end
		var bin_start := 0
		var bin_end := 0
		while offset < glb.size():
			if offset + 8 > glb.size():
				return {}
			var end := offset + 8 + glb.decode_u32(offset)
			if end > glb.size() or end % 4 != 0:
				return {}
			if offset == json_end and glb.decode_u32(offset + 4) == 0x004E4942:
				bin_start = offset + 8
				bin_end = end
			offset = end
		var parsed = JSON.parse_string(glb.slice(20, json_end).get_string_from_utf8())
		if not (parsed is Dictionary):
			return {}
		return {"doc": parsed, "bin_start": bin_start, "bin_end": bin_end}

	static func _glb_ashfox(glb: PackedByteArray) -> Variant:
		var parsed := _parse_glb_chunks(glb)
		if parsed.is_empty():
			return null
		var extras: Variant = parsed.doc.get("extras")
		if not extras is Dictionary:
			return null
		return extras.get("ashfox")

	static func _index(value: Variant) -> int:
		return int(value) if AshfoxWorldWire._whole(value, 0) else -1

	static func _attribute_layout(acc: Dictionary, bv: Dictionary, components: int, expected: int) -> Dictionary:
		var count := _index(acc.get("count"))
		var length := _index(bv.get("byteLength"))
		if count <= 0 or (expected >= 0 and count != expected) or count > MAX_VIEW_BYTES / (4 * components):
			return {}
		if length <= 0 or length > MAX_VIEW_BYTES or acc.has("sparse"):
			return {}
		if acc.get("type") != ["SCALAR", "VEC2", "VEC3", "VEC4"][components - 1]:
			return {}
		var kind := _index(acc.get("componentType"))
		var sizes := {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5126: 4}
		var size: int = sizes.get(kind, 0)
		if size == 0 or typeof(acc.get("normalized", false)) != TYPE_BOOL or (kind == 5126 and acc.get("normalized", false)):
			return {}
		var offset := _index(acc.get("byteOffset", 0))
		var start := _index(bv.get("byteOffset", 0))
		var width := size * components
		var stride := _index(bv.get("byteStride", width))
		if stride < width or stride > 256 or (bv.has("byteStride") and stride % 4 != 0):
			return {}
		if start < 0 or offset < 0 or start % size != 0 or offset % size != 0:
			return {}
		if offset + (count - 1) * stride + width > length:
			return {}
		return {"count": count, "size": size, "stride": stride, "offset": offset, "start": start, "length": length}

	static func _cache_meshopt_view(views: Dictionary, index: int, decoded: PackedByteArray, expected_len: int) -> PackedByteArray:
		if decoded.size() != expected_len:
			return PackedByteArray()
		views[index] = decoded
		views["bytes"] = views.get("bytes", 0) + decoded.size()
		return decoded

	static func _compressed_view(mo: Dictionary, layout: Dictionary, data: PackedByteArray, views: Dictionary, index: int) -> PackedByteArray:
		var start := _index(mo.get("byteOffset", 0))
		var length := _index(mo.get("byteLength"))
		var stride: int = layout.stride
		var count: int = layout.count
		if mo.get("mode") != "ATTRIBUTES" or mo.get("filter", "NONE") != "NONE" or _index(mo.get("buffer")) != 0:
			return PackedByteArray()
		if _index(mo.get("byteStride")) != stride or stride % 4 != 0 or _index(mo.get("count")) != count or layout.length != stride * count:
			return PackedByteArray()
		if start < 0 or length < _meshopt_min_bytes(count, stride) or length > MAX_VIEW_BYTES or start + length > data.size():
			return PackedByteArray()
		if data[start] != 0xA0:
			return PackedByteArray()
		if views.has(index):
			return views[index]
		if views.get("bytes", 0) + layout.length > MAX_VIEW_BYTES:
			views.clear()
		return _cache_meshopt_view(views, index, decode_meshopt_attributes_v0(data.slice(start, start + length), count, stride), layout.length)

	static func _compressed_index_view(mo: Dictionary, count: int, size: int, bv_len: int, data: PackedByteArray, views: Dictionary, index: int) -> PackedByteArray:
		var start := _index(mo.get("byteOffset", 0))
		var length := _index(mo.get("byteLength"))
		var expected_len := count * size
		if mo.get("mode") != "TRIANGLES" or mo.get("filter", "NONE") != "NONE" or _index(mo.get("buffer")) != 0:
			return PackedByteArray()
		if _index(mo.get("byteStride")) != size or (size != 2 and size != 4) or _index(mo.get("count")) != count or count % 3 != 0 or bv_len != expected_len:
			return PackedByteArray()
		if start < 0 or length < 17 + int(count / 3) or length > MAX_VIEW_BYTES or start + length > data.size():
			return PackedByteArray()
		if data[start] != 0xE1:
			return PackedByteArray()
		if views.has(index):
			return views[index]
		if views.get("bytes", 0) + expected_len > MAX_VIEW_BYTES:
			views.clear()
		return _cache_meshopt_view(views, index, decode_meshopt_triangles_v1(data.slice(start, start + length), count, size), expected_len)

	static func _read_index_accessor(doc: Dictionary, bin_chunk: PackedByteArray, acc_idx: Variant, vertex_count: int, views: Dictionary = {}) -> PackedInt32Array:
		if not doc.get("accessors") is Array or not doc.get("bufferViews") is Array:
			return PackedInt32Array()
		var accessors: Array = doc.accessors
		var buffers: Array = doc.bufferViews
		var index := _index(acc_idx)
		if index < 0 or index >= accessors.size() or not accessors[index] is Dictionary:
			return PackedInt32Array()
		var acc: Dictionary = accessors[index]
		var bv_idx := _index(acc.get("bufferView"))
		if bv_idx < 0 or bv_idx >= buffers.size() or not buffers[bv_idx] is Dictionary:
			return PackedInt32Array()
		var bv: Dictionary = buffers[bv_idx]
		var count := _index(acc.get("count"))
		var bv_len := _index(bv.get("byteLength"))
		var kind := _index(acc.get("componentType"))
		var sizes := {5121: 1, 5123: 2, 5125: 4}
		var size: int = sizes.get(kind, 0)
		if size == 0 or count <= 0 or count > MAX_VIEW_BYTES / size or bv_len <= 0 or bv_len > MAX_VIEW_BYTES:
			return PackedInt32Array()
		if acc.get("type") != "SCALAR" or acc.has("sparse") or typeof(acc.get("normalized", false)) != TYPE_BOOL or acc.get("normalized", false):
			return PackedInt32Array()
		var offset := _index(acc.get("byteOffset", 0))
		var start := _index(bv.get("byteOffset", 0))
		if offset < 0 or start < 0 or offset % size != 0 or start % size != 0 or offset + count * size > bv_len:
			return PackedInt32Array()
		if not bv.get("extensions", {}) is Dictionary:
			return PackedInt32Array()
		var exts: Dictionary = bv.get("extensions", {})
		var raw := bin_chunk
		var base := offset
		if exts.has("EXT_meshopt_compression"):
			if not exts["EXT_meshopt_compression"] is Dictionary or offset != 0:
				return PackedInt32Array()
			raw = _compressed_index_view(exts["EXT_meshopt_compression"], count, size, bv_len, bin_chunk, views, bv_idx)
			if raw.is_empty():
				return PackedInt32Array()
		else:
			if _index(bv.get("buffer")) != 0 or start + bv_len > bin_chunk.size():
				return PackedInt32Array()
			base += start
		var out := PackedInt32Array()
		if out.resize(count) != OK:
			return PackedInt32Array()
		for i in range(count):
			var off := base + i * size
			var v: int = raw[off] if kind == 5121 else (raw.decode_u16(off) if kind == 5123 else raw.decode_u32(off))
			if v < 0 or v > 0x7FFFFFFF or (vertex_count >= 0 and v >= vertex_count):
				return PackedInt32Array()
			out[i] = v
		return out

	static func _read_attribute_accessor(doc: Dictionary, bin_chunk: PackedByteArray, acc_idx: Variant, components: int, unit: bool, expected: int = -1, views: Dictionary = {}) -> PackedFloat32Array:
		if not doc.get("accessors") is Array or not doc.get("bufferViews") is Array:
			return PackedFloat32Array()
		var accessors: Array = doc.accessors
		var buffers: Array = doc.bufferViews
		var index := _index(acc_idx)
		if index < 0 or index >= accessors.size() or not accessors[index] is Dictionary:
			return PackedFloat32Array()
		var acc: Dictionary = accessors[index]
		var bv_idx := _index(acc.get("bufferView"))
		if bv_idx < 0 or bv_idx >= buffers.size() or not buffers[bv_idx] is Dictionary:
			return PackedFloat32Array()
		var bv: Dictionary = buffers[bv_idx]
		var layout := _attribute_layout(acc, bv, components, expected)
		if layout.is_empty():
			return PackedFloat32Array()
		var raw := bin_chunk
		var acc_off: int = layout.offset
		if not bv.get("extensions", {}) is Dictionary:
			return PackedFloat32Array()
		var exts: Dictionary = bv.get("extensions", {})
		if exts.has("EXT_meshopt_compression"):
			if not exts["EXT_meshopt_compression"] is Dictionary:
				return PackedFloat32Array()
			raw = _compressed_view(exts["EXT_meshopt_compression"], layout, bin_chunk, views, bv_idx)
			if raw.is_empty():
				return PackedFloat32Array()
		else:
			if _index(bv.get("buffer")) != 0 or layout.start + layout.length > bin_chunk.size():
				return PackedFloat32Array()
			acc_off += layout.start
		var count: int = layout.count
		var stride: int = layout.stride
		var elem_bytes: int = layout["size"]
		var comp_type: int = int(acc.componentType)
		var normalized: bool = acc.get("normalized", false)
		var out := PackedFloat32Array()
		if out.resize(count * components) != OK:
			return PackedFloat32Array()
		for i in range(count):
			for c in range(components):
				var off: int = acc_off + i * stride + c * elem_bytes
				var value: float
				if comp_type == 5120:
					var s8: int = raw[off] - 256 if raw[off] >= 128 else raw[off]
					value = maxf(-1.0, float(s8) / 127.0) if normalized else float(s8)
				elif comp_type == 5121:
					value = float(raw[off]) / 255.0 if normalized else float(raw[off])
				elif comp_type == 5122:
					var u16s: int = raw.decode_u16(off)
					var s16: int = u16s - 65536 if u16s >= 32768 else u16s
					value = maxf(-1.0, float(s16) / 32767.0) if normalized else float(s16)
				elif comp_type == 5123:
					var u16: int = raw.decode_u16(off)
					value = float(u16) / 65535.0 if normalized else float(u16)
				else:
					value = raw.decode_float(off)
				out[i * components + c] = clampf(value, 0.0, 1.0) if unit else value
		return out
