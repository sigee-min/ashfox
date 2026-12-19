# @ashfox:bat-limits
static func _valid_bat_size(data: PackedByteArray, width: int, height: int) -> bool:
	return width > 0 and width <= BAT_MAX_AXIS and width % BAT_TEXELS_PER_BONE == 0 and height > 0 and height <= BAT_MAX_AXIS and data.size() <= BAT_MAX_BYTES and data.size() == width * height * BAT_BYTES_PER_TEXEL

static func load_bat_texture(bat_bytes: PackedByteArray, width: int, height: int) -> ImageTexture:
	if not _valid_bat_size(bat_bytes, width, height):
		return null
	var img := Image.create_from_data(width, height, false, Image.FORMAT_RGBAH, bat_bytes)
	return ImageTexture.create_from_image(img)

static func _bat_motion_limit(data: PackedByteArray, width: int, height: int) -> int:
	var bases := {}
	for off in range(data.size() - width * BAT_BYTES_PER_TEXEL, data.size(), BAT_TEXELS_PER_BONE * BAT_BYTES_PER_TEXEL):
		if data.decode_u64(off + 8) != 0 or data.decode_u64(off + 16) != 0:
			return height
		if data.decode_u64(off) == 0:
			continue
		var version := -data.decode_half(off + 4)
		if version <= 0.0:
			return height
		if version != AshfoxGameWire.GAME_LIMITS["crowdBatVersion"]:
			return 0
		var digits := Vector3(data.decode_half(off), data.decode_half(off + 2), data.decode_half(off + 6)) * 256.0
		if digits != digits.floor() or digits != digits.clamp(Vector3.ZERO, Vector3.ONE * 255.0):
			return 0
		bases[int(digits.x) + (int(digits.y) << 8) + (int(digits.z) << 16)] = true
	if bases.is_empty():
		return height
	var frames := int(float(bases.keys().min()) / width)
	for i in range(bases.size()):
		if not bases.has((width + i) * frames):
			return 0
	return frames if frames + ceili(float(frames * bases.size()) / width) + 1 == height else 0

# Clips tile a dense prefix. Lookup texels and the panel directory follow it.
static func _bat_affine_rows(clips: Dictionary, limit: int) -> int:
	var spans := {}
	for clip in clips.values():
		if not clip is Dictionary or not AshfoxWorldWire._whole(clip.get("startRow"), 0) or not AshfoxWorldWire._whole(clip.get("frameCount"), 1):
			return 0
		var start := int(clip.startRow)
		var frames := int(clip.frameCount)
		if spans.has(start) or start >= limit or frames > limit - start:
			return 0
		spans[start] = frames
	var rows := 0
	for i in range(spans.size()):
		if not spans.has(rows):
			return 0
		rows += int(spans[rows])
	return rows

class BatSample:
	var data: PackedByteArray
	var rows: int
	var texture: ImageTexture
	var boxes := {}

# Keep a bounded runtime-local cache. Snapshot caller-owned bytes so replacing
# a sidecar in place invalidates both its GPU upload and its rest-box results.
var _bat_cache: Array[BatSample] = []

func _bat_sample(data: PackedByteArray, width: int, height: int, clips: Dictionary) -> BatSample:
	if not _valid_bat_size(data, width, height):
		return null
	var rows := _bat_affine_rows(clips, _bat_motion_limit(data, width, height))
	if rows == 0:
		return null
	var size := data.size()
	for entry in _bat_cache:
		if entry.rows == rows and entry.texture.get_width() == width and entry.data == data:
			_bat_cache.erase(entry)
			_bat_cache.append(entry)
			return entry
		size += entry.data.size()
	while _bat_cache.size() >= 8 or size > BAT_MAX_BYTES:
		size -= _bat_cache[0].data.size()
		_bat_cache.pop_front()
	var sample := BatSample.new()
	sample.data = data.duplicate()
	sample.rows = rows
	sample.texture = load_bat_texture(sample.data, width, height)
	_bat_cache.append(sample)
	return sample

static func _compute_bat_aabb(sample: BatSample, rest_aabb: AABB) -> AABB:
	if sample.boxes.has(rest_aabb):
		return sample.boxes[rest_aabb]
	var bones := int(float(sample.texture.get_width()) / float(BAT_TEXELS_PER_BONE))
	var data := sample.data
	var center := rest_aabb.get_center()
	var ext := rest_aabb.size * 0.5
	var out_aabb := rest_aabb
	for r in range(sample.rows):
		for b in range(bones):
			var off: int = (r * bones + b) * (BAT_TEXELS_PER_BONE * BAT_BYTES_PER_TEXEL)
			var r0 := Vector3(data.decode_half(off), data.decode_half(off + 2), data.decode_half(off + 4))
			var r1 := Vector3(data.decode_half(off + 8), data.decode_half(off + 10), data.decode_half(off + 12))
			var r2 := Vector3(data.decode_half(off + 16), data.decode_half(off + 18), data.decode_half(off + 20))
			var tc := Vector3(r0.dot(center) + data.decode_half(off + 6), r1.dot(center) + data.decode_half(off + 14), r2.dot(center) + data.decode_half(off + 22))
			var te := Vector3(r0.abs().dot(ext), r1.abs().dot(ext), r2.abs().dot(ext))
			out_aabb = out_aabb.merge(AABB(tc - te, te * 2.0))
	if sample.boxes.size() >= 32:
		sample.boxes.clear()
	sample.boxes[rest_aabb] = out_aabb
	return out_aabb
