class_name AshfoxVoxelGi
extends RefCounted

## Native Godot 4 Voxel GI haloed-brick LPV pool (Track A, #3047).
## Uses Image.FORMAT_RGBAH tiled slice atlases (800 x 80) matching Three.js RGBA16F
## and Unity ARGBHalf with zero texImage3D requirement and sign-safe Vector3i brick keys.

const SCHEMA_VERSION := 1
const BRICK_CORE := 8
const BRICK_HALO := 1
const BRICK_STRIDE := 10
const CELL_COUNT := 1000
const SLICE_WIDTH := 100
const SLICE_HEIGHT := 10
const ATLAS_COLS := 8
const ATLAS_ROWS := 8
const MAX_BRICKS := 64
const ATLAS_WIDTH := 800
const ATLAS_HEIGHT := 80

const PAYLOAD_MAGIC := [65, 71, 73, 66]
const PAYLOAD_VERSION := 1
const PAYLOAD_HEADER_BYTES := 28
const PAYLOAD_BRICK_HEADER_BYTES := 48
const PAYLOAD_CHANNEL_LAYOUT := 1
const PAYLOAD_FLOATS_PER_CELL := 18
const PAYLOAD_BRICK_BYTES := 72048

const LPV_SH_C0 := 0.28209479
const LPV_SH_C1 := 0.48860251
const LPV_COS_C0 := 0.88622693
const LPV_COS_C1 := 1.02332671
const LPV_DIRECT_WEIGHT := 0.25
const LPV_SIDE_WEIGHT := 0.125
const LPV_BOUNCE_REFLECT := 0.65

const TIER_ITERATIONS := {
	"balanced": 2,
	"high": 3,
	"ultra": 4,
}

const TIER_DIRTY_BUDGET := {
	"balanced": 4,
	"high": 8,
	"ultra": 16,
}

var _bricks: Dictionary = {}
var _slots: Dictionary = {}
var _free_slots: Array[int] = []
var _dirty_queue: Array[Vector3i] = []
var _sh_images: Array[Image] = []
var _sh_textures: Array[ImageTexture] = []
var _packed_image: Image = null
var _packed_texture: ImageTexture = null
var _origin: Vector3 = Vector3.ZERO
var _cell_scale_m: float = 1.0
var _tier: String = "high"
var _disposed: bool = false

func _init(initial_tier: String = "high") -> void:
	_tier = initial_tier if TIER_ITERATIONS.has(initial_tier) else "high"
	for i in range(MAX_BRICKS - 1, -1, -1):
		_free_slots.append(i)
	for _i in range(3):
		var img := Image.create(ATLAS_WIDTH, ATLAS_HEIGHT, false, Image.FORMAT_RGBAH)
		_sh_images.append(img)
		_sh_textures.append(ImageTexture.create_from_image(img))
	_packed_image = Image.create(ATLAS_WIDTH, ATLAS_HEIGHT, false, Image.FORMAT_RGBAH)
	_packed_texture = ImageTexture.create_from_image(_packed_image)

static func chunk_gi_path(cx: int, cz: int) -> String:
	return "chunks/c_%d_%d.gi.bin" % [cx, cz]

static func _is_whole_num(v: Variant) -> bool:
	return (typeof(v) == TYPE_INT or typeof(v) == TYPE_FLOAT) and is_finite(float(v)) and floorf(float(v)) == float(v)

static func _is_finite_vec3_arr(v: Variant) -> bool:
	if typeof(v) != TYPE_ARRAY or (v as Array).size() != 3:
		return false
	var arr := v as Array
	for i in range(3):
		if not (typeof(arr[i]) == TYPE_INT or typeof(arr[i]) == TYPE_FLOAT) or not is_finite(float(arr[i])):
			return false
	return true

static func validate_chunk_meta(meta: Dictionary, cx: int, cz: int) -> String:
	if meta.has("giBinPath"):
		var raw_path: Variant = meta["giBinPath"]
		if typeof(raw_path) != TYPE_STRING or String(raw_path) != chunk_gi_path(cx, cz):
			return "Voxel GI path mismatch: %s != %s" % [str(raw_path), chunk_gi_path(cx, cz)]
	if meta.has("giBrickCount"):
		var raw_cnt: Variant = meta["giBrickCount"]
		if not _is_whole_num(raw_cnt) or int(raw_cnt) <= 0:
			return "Voxel GI brickCount must be a positive integer"
		if not meta.has("giBinPath"):
			return "Voxel GI brickCount declared without giBinPath"
	if meta.has("voxelGi"):
		var raw_gi: Variant = meta["voxelGi"]
		if typeof(raw_gi) != TYPE_DICTIONARY:
			return "Voxel GI metadata must be an object"
		var gm := raw_gi as Dictionary
		if not _is_whole_num(gm.get("schemaVersion", -1)) or int(gm["schemaVersion"]) != SCHEMA_VERSION:
			return "Unsupported voxelGi schemaVersion"
		if not _is_whole_num(gm.get("cx", null)) or not _is_whole_num(gm.get("cz", null)) or int(gm["cx"]) != cx or int(gm["cz"]) != cz:
			return "Voxel GI metadata chunk coordinates mismatch"
		var scale_v: Variant = gm.get("cellScaleM", -1.0)
		if not (typeof(scale_v) == TYPE_INT or typeof(scale_v) == TYPE_FLOAT) or not is_finite(float(scale_v)) or float(scale_v) <= 0.0:
			return "Voxel GI metadata cellScaleM must be positive finite"
		if not _is_finite_vec3_arr(gm.get("boundsMin", null)) or not _is_finite_vec3_arr(gm.get("boundsMax", null)):
			return "Voxel GI metadata bounds must be finite vec3"
		var bmin: Array = gm["boundsMin"]
		var bmax: Array = gm["boundsMax"]
		for i in range(3):
			if float(bmax[i]) < float(bmin[i]):
				return "Voxel GI metadata boundsMax < boundsMin"
		if not _is_whole_num(gm.get("brickCore", -1)) or not _is_whole_num(gm.get("brickHalo", -1)) or int(gm["brickCore"]) != BRICK_CORE or int(gm["brickHalo"]) != BRICK_HALO:
			return "Voxel GI metadata brick dimensions mismatch"
	return ""

static func _read_f32_channel(bytes: PackedByteArray, off: int, length: int, label: String) -> Dictionary:
	var out := PackedFloat32Array()
	out.resize(length)
	for i in range(length):
		var v := bytes.decode_float(off + i * 4)
		if not is_finite(v):
			return {"ok": false, "error": "Voxel GI payload: non-finite %s[%d]" % [label, i]}
		out[i] = v
	return {"ok": true, "data": out, "next": off + length * 4}

static func decode_payload_checked(bytes: PackedByteArray, expected_cx: int, expected_cz: int) -> Dictionary:
	if bytes.size() < PAYLOAD_HEADER_BYTES:
		return {"ok": false, "error": "Voxel GI payload: missing or truncated header", "bricks": []}
	for i in range(PAYLOAD_MAGIC.size()):
		if bytes[i] != PAYLOAD_MAGIC[i]:
			return {"ok": false, "error": "Voxel GI payload: invalid magic", "bricks": []}
	if bytes.decode_u16(4) != PAYLOAD_VERSION:
		return {"ok": false, "error": "Voxel GI payload: unsupported version", "bricks": []}
	if bytes.decode_u16(6) != BRICK_CORE or bytes.decode_u16(8) != BRICK_HALO or bytes.decode_u16(10) != BRICK_STRIDE:
		return {"ok": false, "error": "Voxel GI payload: brick dimensions mismatch", "bricks": []}
	if bytes.decode_u16(12) != PAYLOAD_CHANNEL_LAYOUT:
		return {"ok": false, "error": "Voxel GI payload: unsupported channel layout", "bricks": []}
	if bytes.decode_u16(14) != 0:
		return {"ok": false, "error": "Voxel GI payload: unsupported flags", "bricks": []}
	var chunk_cx := bytes.decode_s32(16)
	var chunk_cz := bytes.decode_s32(20)
	if chunk_cx != expected_cx or chunk_cz != expected_cz:
		return {"ok": false, "error": "Voxel GI payload: chunk coordinate mismatch (%d,%d != %d,%d)" % [chunk_cx, chunk_cz, expected_cx, expected_cz], "bricks": []}
	var brick_count := bytes.decode_u32(24)
	var rem := bytes.size() - PAYLOAD_HEADER_BYTES
	if brick_count <= 0 or rem % PAYLOAD_BRICK_BYTES != 0 or int(rem / PAYLOAD_BRICK_BYTES) != brick_count:
		return {"ok": false, "error": "Voxel GI payload: invalid brick count or byte length", "bricks": []}
	var seen := {}
	var out: Array[Dictionary] = []
	var off := PAYLOAD_HEADER_BYTES
	for i in range(brick_count):
		var bx := bytes.decode_s32(off)
		var by := bytes.decode_s32(off + 4)
		var bz := bytes.decode_s32(off + 8)
		var key := Vector3i(bx, by, bz)
		if seen.has(key):
			return {"ok": false, "error": "Voxel GI payload: duplicate brick coordinate %s" % str(key), "bricks": []}
		seen[key] = true
		var cell_scale := bytes.decode_float(off + 12)
		var bmin := Vector3(bytes.decode_float(off + 16), bytes.decode_float(off + 20), bytes.decode_float(off + 24))
		var bmax := Vector3(bytes.decode_float(off + 28), bytes.decode_float(off + 32), bytes.decode_float(off + 36))
		var valid_b := bytes.decode_u8(off + 40)
		var static_b := bytes.decode_u8(off + 41)
		var reserved := bytes.decode_u16(off + 42)
		var cell_cnt := bytes.decode_u32(off + 44)
		if not is_finite(cell_scale) or cell_scale <= 0.0:
			return {"ok": false, "error": "Voxel GI payload brick[%d]: invalid cellScaleM" % i, "bricks": []}
		if not bmin.is_finite() or not bmax.is_finite() or bmax.x < bmin.x or bmax.y < bmin.y or bmax.z < bmin.z:
			return {"ok": false, "error": "Voxel GI payload brick[%d]: invalid bounds" % i, "bricks": []}
		if valid_b != 1 or static_b > 1 or reserved != 0 or cell_cnt != CELL_COUNT:
			return {"ok": false, "error": "Voxel GI payload brick[%d]: invalid header flags or cellCount" % i, "bricks": []}
		off += PAYLOAD_BRICK_HEADER_BYTES
		var ch_op := _read_f32_channel(bytes, off, CELL_COUNT, "opacity")
		if not bool(ch_op["ok"]): return {"ok": false, "error": str(ch_op["error"]), "bricks": []}
		off = int(ch_op["next"])
		var ch_tr := _read_f32_channel(bytes, off, CELL_COUNT, "transmittance")
		if not bool(ch_tr["ok"]): return {"ok": false, "error": str(ch_tr["error"]), "bricks": []}
		off = int(ch_tr["next"])
		var ch_sky := _read_f32_channel(bytes, off, CELL_COUNT, "skyVisibility")
		if not bool(ch_sky["ok"]): return {"ok": false, "error": str(ch_sky["error"]), "bricks": []}
		off = int(ch_sky["next"])
		var ch_alb := _read_f32_channel(bytes, off, CELL_COUNT * 3, "albedo")
		if not bool(ch_alb["ok"]): return {"ok": false, "error": str(ch_alb["error"]), "bricks": []}
		off = int(ch_alb["next"])
		var ch_shr := _read_f32_channel(bytes, off, CELL_COUNT * 4, "shR")
		if not bool(ch_shr["ok"]): return {"ok": false, "error": str(ch_shr["error"]), "bricks": []}
		off = int(ch_shr["next"])
		var ch_shg := _read_f32_channel(bytes, off, CELL_COUNT * 4, "shG")
		if not bool(ch_shg["ok"]): return {"ok": false, "error": str(ch_shg["error"]), "bricks": []}
		off = int(ch_shg["next"])
		var ch_shb := _read_f32_channel(bytes, off, CELL_COUNT * 4, "shB")
		if not bool(ch_shb["ok"]): return {"ok": false, "error": str(ch_shb["error"]), "bricks": []}
		off = int(ch_shb["next"])
		var em := PackedFloat32Array()
		em.resize(CELL_COUNT * 3)
		em.fill(0.0)
		out.append({
			"cx": bx, "cy": by, "cz": bz,
			"cell_scale_m": cell_scale,
			"bounds_min": bmin, "bounds_max": bmax,
			"valid": true,
			"static_bounce_excluded": static_b == 1,
			"baked_sh": true,
			"opacity": ch_op["data"],
			"transmittance": ch_tr["data"],
			"sky_visibility": ch_sky["data"],
			"albedo": ch_alb["data"],
			"emissive": em,
			"sh_r": ch_shr["data"],
			"sh_g": ch_shg["data"],
			"sh_b": ch_shb["data"],
		})
	return {"ok": true, "error": "", "bricks": out}

static func cell_index(px: int, py: int, pz: int) -> int:
	return (pz * BRICK_STRIDE + px) * BRICK_STRIDE + py

static func blend_volume_normal(face_n: Vector3, vol_n: Vector3, blend: float = 0.62) -> Vector3:
	if vol_n.length() <= 1e-5:
		return face_n.normalized() if face_n.length() > 1e-5 else Vector3.UP
	var fn := face_n.normalized()
	var vn := vol_n.normalized()
	var b := fn.lerp(vn, clampf(blend, 0.0, 1.0))
	return b.normalized() if b.length() > 1e-5 else fn

static func eval_canopy_disp(wp: Vector3, sway_w: float, time: float, amp: float, freq: float) -> Vector3:
	if sway_w <= 0.0 or amp <= 0.0:
		return Vector3.ZERO
	var t := time * freq
	var p1 := wp.x * 0.29 + wp.z * 0.21 + wp.y * 0.14
	var p2 := wp.x * -0.17 + wp.z * 0.26 + wp.y * 0.09
	var gust := sin(t + p1) * (0.68 + 0.32 * sin(t * 0.43 + p2))
	var flutter := 0.22 * sin(t * 1.85 + wp.dot(Vector3(0.71, 0.53, -0.61)))
	var w := clampf(sway_w, 0.0, 0.75) * amp
	return Vector3((0.82 * gust - 0.57 * flutter) * w, 0.12 * flutter * w, (0.57 * gust + 0.82 * flutter) * w)

func set_tier(next_tier: String) -> void:
	if TIER_ITERATIONS.has(next_tier):
		_tier = next_tier

func get_tier() -> String:
	return _tier

func active_brick_count() -> int:
	return _bricks.size()

func has_brick(coord: Vector3i) -> bool:
	return _bricks.has(coord)

func get_brick_slot(coord: Vector3i) -> int:
	return int(_slots.get(coord, -1))

func get_atlas_layout() -> Dictionary:
	return {
		"brick_core": BRICK_CORE,
		"brick_halo": BRICK_HALO,
		"brick_stride": BRICK_STRIDE,
		"cell_scale_m": _cell_scale_m,
		"origin": _origin,
		"atlas_cols": ATLAS_COLS,
		"atlas_rows": ATLAS_ROWS,
		"atlas_width": ATLAS_WIDTH,
		"atlas_height": ATLAS_HEIGHT,
	}

func fill_brick_keys(dst: Array) -> int:
	if dst.size() < MAX_BRICKS:
		dst.resize(MAX_BRICKS)
	var keys := _slots.keys()
	keys.sort_custom(func(a: Vector3i, b: Vector3i) -> bool:
		if a.x != b.x: return a.x < b.x
		if a.y != b.y: return a.y < b.y
		return a.z < b.z
	)
	var count := mini(keys.size(), MAX_BRICKS)
	for i in range(count):
		var k: Vector3i = keys[i]
		dst[i] = Vector4(float(k.x), float(k.y), float(k.z), float(_slots[k]))
	for i in range(count, MAX_BRICKS):
		dst[i] = Vector4(0.0, 0.0, 0.0, -1.0)
	return count

func register_brick(coord: Vector3i, brick_data: Dictionary) -> int:
	if _disposed:
		return -1
	var slot: int = int(_slots.get(coord, -1))
	if slot < 0:
		if _free_slots.is_empty():
			return -1
		slot = _free_slots.pop_back()
		_slots[coord] = slot
	if _bricks.is_empty() and brick_data.has("cell_scale_m") and brick_data.has("bounds_min"):
		var scale_m := float(brick_data["cell_scale_m"])
		if is_finite(scale_m) and scale_m > 0.0:
			_cell_scale_m = scale_m
			var span := float(BRICK_CORE) * scale_m
			var bmin: Vector3 = brick_data["bounds_min"]
			_origin = Vector3(bmin.x - float(coord.x) * span, bmin.y - float(coord.y) * span, bmin.z - float(coord.z) * span)
	_bricks[coord] = brick_data
	if bool(brick_data.get("baked_sh", false)):
		_upload_brick_to_images(slot, brick_data)
	elif not _dirty_queue.has(coord):
		_dirty_queue.append(coord)
	return slot

func _scrub_neighbor_halo(coord: Vector3i, x_axis: bool, c_idx: int) -> void:
	if not _bricks.has(coord):
		return
	var nb: Dictionary = _bricks[coord]
	for py in range(BRICK_STRIDE):
		for t in range(BRICK_STRIDE):
			var off := (cell_index(c_idx, py, t) if x_axis else cell_index(t, py, c_idx)) * 4
			for ch in ["sh_r", "sh_g", "sh_b"]:
				var arr: PackedFloat32Array = nb[ch]
				for c in range(4):
					arr[off + c] = 0.0
	if _slots.has(coord):
		_upload_brick_to_images(int(_slots[coord]), nb)
	if not bool(nb.get("baked_sh", false)) and not _dirty_queue.has(coord):
		_dirty_queue.append(coord)

func _clear_brick_slot(slot: int) -> void:
	if _packed_image == null:
		return
	var col := slot % ATLAS_COLS
	var row := slot / ATLAS_COLS
	var rect := Rect2i(col * SLICE_WIDTH, row * SLICE_HEIGHT, SLICE_WIDTH, SLICE_HEIGHT)
	for ch_idx in range(_sh_images.size()):
		_sh_images[ch_idx].fill_rect(rect, Color(0.0, 0.0, 0.0, 0.0))
	_packed_image.fill_rect(rect, Color(0.0, 0.0, 0.0, 0.0))

func evict_brick(coord: Vector3i) -> bool:
	if not _bricks.has(coord):
		return false
	var b: Dictionary = _bricks[coord]
	for ch in ["sh_r", "sh_g", "sh_b", "emissive"]:
		if b.has(ch):
			(b[ch] as PackedFloat32Array).fill(0.0)
	if _slots.has(coord):
		var slot: int = int(_slots[coord])
		_clear_brick_slot(slot)
		_slots.erase(coord)
		_free_slots.append(slot)
	_bricks.erase(coord)
	_dirty_queue.erase(coord)
	_scrub_neighbor_halo(coord + Vector3i(1, 0, 0), true, 0)
	_scrub_neighbor_halo(coord + Vector3i(-1, 0, 0), true, BRICK_STRIDE - 1)
	_scrub_neighbor_halo(coord + Vector3i(0, 0, 1), false, 0)
	_scrub_neighbor_halo(coord + Vector3i(0, 0, -1), false, BRICK_STRIDE - 1)
	flush_atlas_textures()
	return true

func eval_indirect(coord: Vector3i, px: int, py: int, pz: int, normal: Vector3, static_bounce_applied: bool = false) -> Dictionary:
	if not _bricks.has(coord):
		return {"r": 0.0, "g": 0.0, "b": 0.0, "sky_visibility": 1.0, "valid": false}
	var brick: Dictionary = _bricks[coord]
	var idx := cell_index(px, py, pz)
	var sky_arr: PackedFloat32Array = brick["sky_visibility"]
	if static_bounce_applied and not bool(brick.get("static_bounce_excluded", true)):
		return {"r": 0.0, "g": 0.0, "b": 0.0, "sky_visibility": sky_arr[idx], "valid": true}
	var n := normal.normalized() if normal.length() > 1e-5 else Vector3.UP
	var sh_r: PackedFloat32Array = brick["sh_r"]
	var sh_g: PackedFloat32Array = brick["sh_g"]
	var sh_b: PackedFloat32Array = brick["sh_b"]
	var off := idx * 4
	var eval_ch := func(buf: PackedFloat32Array) -> float:
		var v := buf[off] * LPV_COS_C0 + (buf[off + 1] * n.x + buf[off + 2] * n.y + buf[off + 3] * n.z) * LPV_COS_C1
		return v if v > 0.0 else 0.0
	return {
		"r": eval_ch.call(sh_r),
		"g": eval_ch.call(sh_g),
		"b": eval_ch.call(sh_b),
		"sky_visibility": sky_arr[idx],
		"valid": true,
	}

func _add_sh_dir(buf: PackedFloat32Array, off: int, energy: float, dx: float, dy: float, dz: float) -> void:
	buf[off] = buf[off] + energy * LPV_SH_C0
	buf[off + 1] = buf[off + 1] + energy * LPV_SH_C1 * dx
	buf[off + 2] = buf[off + 2] + energy * LPV_SH_C1 * dy
	buf[off + 3] = buf[off + 3] + energy * LPV_SH_C1 * dz

func _cell_pass(brick: Dictionary, idx: int) -> float:
	var op: PackedFloat32Array = brick["opacity"]
	var tr: PackedFloat32Array = brick["transmittance"]
	return clampf(1.0 - op[idx] * (1.0 - tr[idx]), 0.0, 1.0)

func _eval_flux(buf: PackedFloat32Array, off: int, dx: float, dy: float, dz: float) -> float:
	var v := buf[off] * LPV_SH_C0 + (buf[off + 1] * dx + buf[off + 2] * dy + buf[off + 3] * dz) * LPV_SH_C1
	return v if v > 0.0 else 0.0

func _solve_brick(brick: Dictionary, sun_dir: Vector3, sun_rgb: Color, emissive_scale: float) -> void:
	var sh_r: PackedFloat32Array = brick["sh_r"]
	var sh_g: PackedFloat32Array = brick["sh_g"]
	var sh_b: PackedFloat32Array = brick["sh_b"]
	sh_r.fill(0.0)
	sh_g.fill(0.0)
	sh_b.fill(0.0)
	var em: PackedFloat32Array = brick["emissive"]
	var sky: PackedFloat32Array = brick["sky_visibility"]
	var alb: PackedFloat32Array = brick["albedo"]
	var s := sun_dir.normalized() if sun_dir.length() > 1e-5 else Vector3.UP
	var dirs := [
		Vector3i(1, 0, 0), Vector3i(-1, 0, 0),
		Vector3i(0, 1, 0), Vector3i(0, -1, 0),
		Vector3i(0, 0, 1), Vector3i(0, 0, -1),
	]
	for pz in range(BRICK_STRIDE):
		for px in range(BRICK_STRIDE):
			for py in range(BRICK_STRIDE):
				var idx := cell_index(px, py, pz)
				var off := idx * 4
				var off3 := idx * 3
				var er := em[off3] * emissive_scale
				var eg := em[off3 + 1] * emissive_scale
				var eb := em[off3 + 2] * emissive_scale
				if er > 0.0 or eg > 0.0 or eb > 0.0:
					sh_r[off] += er * LPV_SH_C0
					sh_g[off] += eg * LPV_SH_C0
					sh_b[off] += eb * LPV_SH_C0
				if _cell_pass(brick, idx) <= 0.01 or sky[idx] <= 0.0:
					continue
				for d: Vector3i in dirs:
					var nx := px + d.x
					var ny := py + d.y
					var nz := pz + d.z
					if nx < 0 or nx >= BRICK_STRIDE or ny < 0 or ny >= BRICK_STRIDE or nz < 0 or nz >= BRICK_STRIDE:
						continue
					var n_idx := cell_index(nx, ny, nz)
					if _cell_pass(brick, n_idx) > 0.01:
						continue
					var ndl := maxf(0.0, -(float(d.x) * s.x + float(d.y) * s.y + float(d.z) * s.z))
					if ndl <= 0.0:
						continue
					var k := ndl * sky[idx] * LPV_BOUNCE_REFLECT
					var no3 := n_idx * 3
					_add_sh_dir(sh_r, off, sun_rgb.r * alb[no3] * k, -d.x, -d.y, -d.z)
					_add_sh_dir(sh_g, off, sun_rgb.g * alb[no3 + 1] * k, -d.x, -d.y, -d.z)
					_add_sh_dir(sh_b, off, sun_rgb.b * alb[no3 + 2] * k, -d.x, -d.y, -d.z)
	var iters: int = TIER_ITERATIONS.get(_tier, 3)
	for _it in range(iters):
		var tmp_r := sh_r.duplicate()
		var tmp_g := sh_g.duplicate()
		var tmp_b := sh_b.duplicate()
		for pz in range(BRICK_STRIDE):
			for px in range(BRICK_STRIDE):
				for py in range(BRICK_STRIDE):
					var s_idx := cell_index(px, py, pz)
					var s_off := s_idx * 4
					for d: Vector3i in dirs:
						var nx := px + d.x
						var ny := py + d.y
						var nz := pz + d.z
						if nx < 0 or nx >= BRICK_STRIDE or ny < 0 or ny >= BRICK_STRIDE or nz < 0 or nz >= BRICK_STRIDE:
							continue
						var fr := _eval_flux(sh_r, s_off, d.x, d.y, d.z)
						var fg := _eval_flux(sh_g, s_off, d.x, d.y, d.z)
						var fb := _eval_flux(sh_b, s_off, d.x, d.y, d.z)
						if fr <= 1e-6 and fg <= 1e-6 and fb <= 1e-6:
							continue
						var d_idx := cell_index(nx, ny, nz)
						var pass_v := _cell_pass(brick, d_idx)
						if pass_v <= 0.01:
							if _cell_pass(brick, s_idx) > 0.01:
								var ao := d_idx * 3
								var wk := LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT
								_add_sh_dir(tmp_r, s_off, fr * alb[ao] * wk, -d.x, -d.y, -d.z)
								_add_sh_dir(tmp_g, s_off, fg * alb[ao + 1] * wk, -d.x, -d.y, -d.z)
								_add_sh_dir(tmp_b, s_off, fb * alb[ao + 2] * wk, -d.x, -d.y, -d.z)
							continue
						var d_off := d_idx * 4
						var wd := LPV_DIRECT_WEIGHT * pass_v
						_add_sh_dir(tmp_r, d_off, fr * wd, d.x, d.y, d.z)
						_add_sh_dir(tmp_g, d_off, fg * wd, d.x, d.y, d.z)
						_add_sh_dir(tmp_b, d_off, fb * wd, d.x, d.y, d.z)
						var ws := LPV_SIDE_WEIGHT * pass_v
						for sd: Vector3i in dirs:
							if sd.x * d.x + sd.y * d.y + sd.z * d.z != 0:
								continue
							_add_sh_dir(tmp_r, d_off, fr * ws, sd.x, sd.y, sd.z)
							_add_sh_dir(tmp_g, d_off, fg * ws, sd.x, sd.y, sd.z)
							_add_sh_dir(tmp_b, d_off, fb * ws, sd.x, sd.y, sd.z)
		sh_r = tmp_r
		sh_g = tmp_g
		sh_b = tmp_b
	brick["sh_r"] = sh_r
	brick["sh_g"] = sh_g
	brick["sh_b"] = sh_b

func _exchange_borders() -> void:
	var last := BRICK_HALO + BRICK_CORE - 1
	var max_c := BRICK_STRIDE - 1
	for coord: Vector3i in _bricks.keys():
		var b: Dictionary = _bricks[coord]
		var nx_key := coord + Vector3i(1, 0, 0)
		if _bricks.has(nx_key):
			var nb: Dictionary = _bricks[nx_key]
			for py in range(BRICK_STRIDE):
				for pz in range(BRICK_STRIDE):
					for ch in ["sh_r", "sh_g", "sh_b"]:
						var ba: PackedFloat32Array = b[ch]
						var na: PackedFloat32Array = nb[ch]
						var lo := cell_index(last, py, pz) * 4
						var hi := cell_index(BRICK_HALO, py, pz) * 4
						var lo_h := cell_index(max_c, py, pz) * 4
						var hi_h := cell_index(0, py, pz) * 4
						for c in range(4):
							var avg := 0.5 * (ba[lo + c] + na[hi + c])
							ba[lo + c] = avg
							na[hi + c] = avg
							ba[lo_h + c] = na[hi + c]
							na[hi_h + c] = ba[lo + c]
		var nz_key := coord + Vector3i(0, 0, 1)
		if _bricks.has(nz_key):
			var nbz: Dictionary = _bricks[nz_key]
			for py in range(BRICK_STRIDE):
				for px in range(BRICK_STRIDE):
					for ch in ["sh_r", "sh_g", "sh_b"]:
						var ba: PackedFloat32Array = b[ch]
						var na: PackedFloat32Array = nbz[ch]
						var lo := cell_index(px, py, last) * 4
						var hi := cell_index(px, py, BRICK_HALO) * 4
						var lo_h := cell_index(px, py, max_c) * 4
						var hi_h := cell_index(px, py, 0) * 4
						for c in range(4):
							var avg := 0.5 * (ba[lo + c] + na[hi + c])
							ba[lo + c] = avg
							na[hi + c] = avg
							ba[lo_h + c] = na[hi + c]
							na[hi_h + c] = ba[lo + c]

func _upload_brick_to_images(slot: int, brick: Dictionary) -> void:
	if _packed_image == null or slot < 0 or slot >= MAX_BRICKS:
		return
	var col := slot % ATLAS_COLS
	var row := slot / ATLAS_COLS
	var sh_r: PackedFloat32Array = brick["sh_r"]
	var sh_g: PackedFloat32Array = brick["sh_g"]
	var sh_b: PackedFloat32Array = brick["sh_b"]
	var sky: PackedFloat32Array = brick["sky_visibility"]
	var op: PackedFloat32Array = brick["opacity"]
	var gi_mask := 1.0 if bool(brick.get("static_bounce_excluded", true)) else 0.0
	for pz in range(BRICK_STRIDE):
		for py in range(BRICK_STRIDE):
			for px in range(BRICK_STRIDE):
				var idx := cell_index(px, py, pz)
				var off := idx * 4
				var tx := col * SLICE_WIDTH + py * BRICK_STRIDE + px
				var ty := row * SLICE_HEIGHT + pz
				_sh_images[0].set_pixel(tx, ty, Color(sh_r[off], sh_r[off + 1], sh_r[off + 2], sh_r[off + 3]))
				_sh_images[1].set_pixel(tx, ty, Color(sh_g[off], sh_g[off + 1], sh_g[off + 2], sh_g[off + 3]))
				_sh_images[2].set_pixel(tx, ty, Color(sh_b[off], sh_b[off + 1], sh_b[off + 2], sh_b[off + 3]))
				var ir := maxf(sh_r[off] * LPV_COS_C0, 0.0) * gi_mask
				var ig := maxf(sh_g[off] * LPV_COS_C0, 0.0) * gi_mask
				var ib := maxf(sh_b[off] * LPV_COS_C0, 0.0) * gi_mask
				var alpha := clampf(sky[idx], 0.0, 1.0) * clampf(1.0 - op[idx], 0.0, 1.0)
				_packed_image.set_pixel(tx, ty, Color(ir, ig, ib, alpha))

func flush_atlas_textures() -> void:
	if _disposed:
		return
	for ch_idx in range(_sh_textures.size()):
		_sh_textures[ch_idx].update(_sh_images[ch_idx])
	if _packed_texture != null and _packed_image != null:
		_packed_texture.update(_packed_image)

func step_dirty(sun_dir: Vector3, sun_rgb: Color, emissive_scale: float = 1.0) -> int:
	var budget: int = TIER_DIRTY_BUDGET.get(_tier, 8)
	var updated := 0
	while updated < budget and not _dirty_queue.is_empty():
		var coord: Vector3i = _dirty_queue.pop_front()
		if not _bricks.has(coord):
			continue
		var brick: Dictionary = _bricks[coord]
		if not bool(brick.get("baked_sh", false)):
			_solve_brick(brick, sun_dir, sun_rgb, emissive_scale)
		updated += 1
	if updated > 0:
		_exchange_borders()
		for coord: Vector3i in _slots.keys():
			if _bricks.has(coord):
				_upload_brick_to_images(int(_slots[coord]), _bricks[coord])
		flush_atlas_textures()
	return updated

func get_sh_texture(channel: int) -> ImageTexture:
	return _sh_textures[clampi(channel, 0, 2)]

func get_packed_texture() -> ImageTexture:
	return _packed_texture

func dispose() -> void:
	if _disposed:
		return
	_disposed = true
	_bricks.clear()
	_slots.clear()
	_free_slots.clear()
	_dirty_queue.clear()
	_sh_images.clear()
	_sh_textures.clear()
	_packed_image = null
	_packed_texture = null
