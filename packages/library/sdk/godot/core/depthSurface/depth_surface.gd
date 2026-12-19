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
