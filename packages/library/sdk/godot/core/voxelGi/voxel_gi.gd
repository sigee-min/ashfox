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
const ATLAS_WIDTH := 800
const ATLAS_HEIGHT := 80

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
var _dirty_queue: Array[Vector3i] = []
var _sh_images: Array[Image] = []
var _sh_textures: Array[ImageTexture] = []
var _tier: String = "high"

func _init(initial_tier: String = "high") -> void:
	_tier = initial_tier if TIER_ITERATIONS.has(initial_tier) else "high"
	for _i in range(3):
		var img := Image.create(ATLAS_WIDTH, ATLAS_HEIGHT, false, Image.FORMAT_RGBAH)
		_sh_images.append(img)
		_sh_textures.append(ImageTexture.create_from_image(img))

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

func register_brick(coord: Vector3i, brick_data: Dictionary) -> void:
	_bricks[coord] = brick_data
	if not _dirty_queue.has(coord):
		_dirty_queue.append(coord)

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
	if not _dirty_queue.has(coord):
		_dirty_queue.append(coord)

func evict_brick(coord: Vector3i) -> bool:
	if not _bricks.has(coord):
		return false
	var b: Dictionary = _bricks[coord]
	for ch in ["sh_r", "sh_g", "sh_b", "emissive"]:
		(b[ch] as PackedFloat32Array).fill(0.0)
	_bricks.erase(coord)
	_dirty_queue.erase(coord)
	_scrub_neighbor_halo(coord + Vector3i(1, 0, 0), true, 0)
	_scrub_neighbor_halo(coord + Vector3i(-1, 0, 0), true, BRICK_STRIDE - 1)
	_scrub_neighbor_halo(coord + Vector3i(0, 0, 1), false, 0)
	_scrub_neighbor_halo(coord + Vector3i(0, 0, -1), false, BRICK_STRIDE - 1)
	return true

func eval_indirect(coord: Vector3i, px: int, py: int, pz: int, normal: Vector3, static_bounce_applied: bool = false) -> Dictionary:
	if not _bricks.has(coord):
		return {"r": 0.0, "g": 0.0, "b": 0.0, "sky_visibility": 1.0, "valid": false}
	var brick: Dictionary = _bricks[coord]
	if static_bounce_applied and not bool(brick.get("static_bounce_excluded", true)):
		return {"r": 0.0, "g": 0.0, "b": 0.0, "sky_visibility": 1.0, "valid": true}
	var idx := cell_index(px, py, pz)
	var n := normal.normalized() if normal.length() > 1e-5 else Vector3.UP
	var sh_r: PackedFloat32Array = brick["sh_r"]
	var sh_g: PackedFloat32Array = brick["sh_g"]
	var sh_b: PackedFloat32Array = brick["sh_b"]
	var off := idx * 4
	var eval_ch := func(buf: PackedFloat32Array) -> float:
		var v := buf[off] * LPV_COS_C0 + (buf[off + 1] * n.x + buf[off + 2] * n.y + buf[off + 3] * n.z) * LPV_COS_C1
		return v if v > 0.0 else 0.0
	var sky_arr: PackedFloat32Array = brick["sky_visibility"]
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
	var col := slot % ATLAS_COLS
	var row := slot / ATLAS_COLS
	var channels := ["sh_r", "sh_g", "sh_b"]
	for ch_idx in range(3):
		var arr: PackedFloat32Array = brick[channels[ch_idx]]
		var img := _sh_images[ch_idx]
		for pz in range(BRICK_STRIDE):
			for py in range(BRICK_STRIDE):
				for px in range(BRICK_STRIDE):
					var off := cell_index(px, py, pz) * 4
					var tx := col * SLICE_WIDTH + py * BRICK_STRIDE + px
					var ty := row * SLICE_HEIGHT + pz
					img.set_pixel(tx, ty, Color(arr[off], arr[off + 1], arr[off + 2], arr[off + 3]))
		_sh_textures[ch_idx].update(img)

func step_dirty(sun_dir: Vector3, sun_rgb: Color, emissive_scale: float = 1.0) -> int:
	var budget: int = TIER_DIRTY_BUDGET.get(_tier, 8)
	var updated := 0
	var touched: Array[Vector3i] = []
	while updated < budget and not _dirty_queue.is_empty():
		var coord: Vector3i = _dirty_queue.pop_front()
		if not _bricks.has(coord):
			continue
		var brick: Dictionary = _bricks[coord]
		_solve_brick(brick, sun_dir, sun_rgb, emissive_scale)
		touched.append(coord)
		updated += 1
	if updated > 0:
		_exchange_borders()
		var keys := _bricks.keys()
		for i in range(mini(keys.size(), ATLAS_COLS * ATLAS_ROWS)):
			_upload_brick_to_images(i, _bricks[keys[i]])
	return updated

func get_sh_texture(channel: int) -> ImageTexture:
	return _sh_textures[clampi(channel, 0, 2)]

func dispose() -> void:
	_bricks.clear()
	_dirty_queue.clear()
	_sh_images.clear()
	_sh_textures.clear()
