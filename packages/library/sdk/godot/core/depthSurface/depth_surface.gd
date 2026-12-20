class_name AshfoxDepthSurface
extends RefCounted

## Canonical Look P2-C producer for Godot 4 Forward+:
## depth-writing POM step tiers (12/20/32), reversed-Z depth helper,
## and pre-water snapshot / #3035 SSR handoff uniform binder.

const CONTRACT_VERSION := 1
const MAX_RELIEF_DEPTH_M := 0.05
const MAX_DEPTH_RAY_OFFSET_M := 0.25
const MIN_GRAZING_NDOTV := 0.15
const BEVEL_WIDTH_M := 0.035
const BEVEL_MAX_TILT := 0.65
const WATER_UV_MARGIN := 0.002
const WATER_FOREGROUND_BIAS_M := 0.015
const WATER_CENTER_BIAS_M := 0.025
const POM_DEPTH_SWITCH_MIN_PX := 0.5
const POM_DEPTH_SWITCH_FULL_PX := 1.5
const POM_DEPTH_SWITCH_START_M := 5.0
const POM_DEPTH_SWITCH_END_M := 10.0


static func should_use_depth_write_pom(
	nearest_dist_m: float,
	max_relief_depth_m: float,
	viewport_height_px: float,
	proj11: float,
	fade_end_m: float = POM_DEPTH_SWITCH_END_M,
	is_ortho: bool = false
) -> bool:
	if max_relief_depth_m <= 0.0 or viewport_height_px <= 0.0 or proj11 == 0.0 or fade_end_m <= 0.0:
		return false
	var d := maxf(nearest_dist_m, 0.001)
	if not is_ortho and d >= fade_end_m:
		return false
	var proj_scale_px := 0.5 * viewport_height_px * absf(proj11)
	var disp_px := max_relief_depth_m * proj_scale_px if is_ortho else (max_relief_depth_m * proj_scale_px) / d
	return disp_px > POM_DEPTH_SWITCH_MIN_PX


static func eval_effective_pom_relief_m(
	tile_max_relief_depth_m: float,
	nearest_dist_m: float,
	fade_start_m: float = POM_DEPTH_SWITCH_START_M,
	fade_end_m: float = POM_DEPTH_SWITCH_END_M,
	is_ortho: bool = false
) -> float:
	if tile_max_relief_depth_m <= 0.0 or fade_end_m <= 0.0:
		return 0.0
	if is_ortho:
		return tile_max_relief_depth_m
	var denom := maxf(fade_end_m - fade_start_m, 0.001)
	var t := clampf((nearest_dist_m - fade_start_m) / denom, 0.0, 1.0)
	var dist_fade := 1.0 - t * t * (3.0 - 2.0 * t)
	return tile_max_relief_depth_m * dist_fade


static func compute_tile_max_relief_depth(
	layer_depths_m: PackedFloat32Array,
	referenced_layers: PackedInt32Array,
	border_layers: PackedInt32Array = PackedInt32Array()
) -> float:
	var max_d := 0.0
	var depth_len := layer_depths_m.size()
	for layer_idx in referenced_layers:
		if layer_idx >= 0 and layer_idx < depth_len:
			max_d = maxf(max_d, layer_depths_m[layer_idx])
		if layer_idx >= 0 and layer_idx < border_layers.size():
			var b := border_layers[layer_idx]
			if b >= 0 and b < depth_len:
				max_d = maxf(max_d, layer_depths_m[b])
	return max_d


## Returns "near" (POM + self-shadow + DEPTH), "mid" (POM + self-shadow, early-Z), or "far".
static func select_pom_depth_variant(
	nearest_dist_m: float,
	tile_max_relief_depth_m: float,
	viewport_height_px: float,
	proj11: float,
	fade_start_m: float = POM_DEPTH_SWITCH_START_M,
	fade_end_m: float = POM_DEPTH_SWITCH_END_M,
	is_ortho: bool = false
) -> String:
	if fade_end_m <= 0.0 or (not is_ortho and nearest_dist_m >= fade_end_m):
		return "far"
	var eff := eval_effective_pom_relief_m(
		tile_max_relief_depth_m,
		nearest_dist_m,
		fade_start_m,
		fade_end_m,
		is_ortho
	)
	return "near" if should_use_depth_write_pom(
		nearest_dist_m,
		eff,
		viewport_height_px,
		proj11,
		fade_end_m,
		is_ortho
	) else "mid"


static func select_terrain_variant(
	instance: GeometryInstance3D,
	near_mat: ShaderMaterial,
	mid_mat: ShaderMaterial,
	far_mat: ShaderMaterial,
	nearest_dist_m: float,
	tile_max_relief_depth_m: float,
	viewport_height_px: float,
	proj11: float,
	fade_start_m: float = POM_DEPTH_SWITCH_START_M,
	fade_end_m: float = POM_DEPTH_SWITCH_END_M,
	is_ortho: bool = false
) -> String:
	if instance == null:
		return "far"
	var proj_scale_px := 0.5 * viewport_height_px * absf(proj11)
	if near_mat != null:
		near_mat.set_shader_parameter("pom_proj_scale_px", proj_scale_px)
	if mid_mat != null:
		mid_mat.set_shader_parameter("pom_proj_scale_px", proj_scale_px)
	var variant := select_pom_depth_variant(
		nearest_dist_m,
		tile_max_relief_depth_m,
		viewport_height_px,
		proj11,
		fade_start_m,
		fade_end_m,
		is_ortho
	)
	var next_mat := near_mat if variant == "near" else (mid_mat if variant == "mid" else far_mat)
	if next_mat != null and instance.material_override != next_mat:
		instance.material_override = next_mat
	return variant


static func select_terrain_material(
	instance: GeometryInstance3D,
	near_mat: ShaderMaterial,
	far_mat: ShaderMaterial,
	nearest_dist_m: float,
	max_relief_depth_m: float,
	viewport_height_px: float,
	proj11: float,
	fade_end_m: float = POM_DEPTH_SWITCH_END_M,
	is_ortho: bool = false
) -> bool:
	if instance == null:
		return false
	var proj_scale_px := 0.5 * viewport_height_px * absf(proj11)
	if near_mat != null:
		near_mat.set_shader_parameter("pom_proj_scale_px", proj_scale_px)
	var use_near := should_use_depth_write_pom(
		nearest_dist_m,
		max_relief_depth_m,
		viewport_height_px,
		proj11,
		fade_end_m,
		is_ortho
	)
	var next_mat := near_mat if use_near else far_mat
	if next_mat != null and instance.material_override != next_mat:
		instance.material_override = next_mat
	return use_near


static func resolve_pom_effective_steps(base_steps: int) -> int:
	if base_steps <= 0:
		return 0
	if base_steps <= 6:
		return 12
	if base_steps <= 8:
		return 20
	return 32


static func tier_pom_steps(tier_name: String) -> int:
	match tier_name:
		"balanced":
			return 12
		"high":
			return 20
		"ultra":
			return 32
		_:
			return 0


static func apply_water_ssr_handoff(
	material: ShaderMaterial,
	ssr_texture: Texture2D,
	weight: float = 1.0
) -> void:
	if material == null:
		return
	var has_ssr := ssr_texture != null
	material.set_shader_parameter("uHasExternalSsr", 1.0 if has_ssr else 0.0)
	material.set_shader_parameter("uSsrColorMap", ssr_texture)
	material.set_shader_parameter("uSsrWeight", clampf(weight, 0.0, 1.0))
