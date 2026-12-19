shader_type canvas_item;
render_mode unshaded;

// Depth-rejecting bilateral half-to-full resolution volumetric shaft upsample (#3048 Track B).
#include "sun_visibility.gdshaderinc"

uniform sampler2D color_tex : filter_linear;
uniform sampler2D depth_tex : filter_nearest;
uniform sampler2D shaft_tex : filter_linear;
uniform vec2 half_texel = vec2(1.0 / 960.0, 1.0 / 540.0);
uniform vec2 camera_near_far = vec2(0.25, 600.0);
uniform float depth_reject_sigma_m = 0.35;
uniform float shaft_intensity = 1.0;

float linear_view_depth(float depth_sample) {
	float ndc_z = depth_sample * 2.0 - 1.0;
	float n = camera_near_far.x;
	float f = camera_near_far.y;
	return (2.0 * n * f) / max(f + n - ndc_z * (f - n), 0.0001);
}

void fragment() {
	vec4 base_col = texture(color_tex, UV);
	float center_depth_m = linear_view_depth(texture(depth_tex, UV).r);
	vec2 base_uv = floor(UV / half_texel) * half_texel + half_texel * 0.5;
	vec3 acc = vec3(0.0);
	float w_sum = 0.0;
	for (int y = 0; y <= 1; y++) {
		for (int x = 0; x <= 1; x++) {
			vec2 s_uv = clamp(base_uv + vec2(float(x) - 0.5, float(y) - 0.5) * half_texel, vec2(0.0), vec2(1.0));
			float s_depth_m = linear_view_depth(texture(depth_tex, s_uv).r);
			float w = ashfoxSunVisBilateralWeight(center_depth_m, s_depth_m, depth_reject_sigma_m);
			acc += texture(shaft_tex, s_uv).rgb * w;
			w_sum += w;
		}
	}
	vec3 shaft = w_sum > 0.0001 ? acc / w_sum : texture(shaft_tex, UV).rgb;
	COLOR = vec4(base_col.rgb + shaft * shaft_intensity, base_col.a);
}
