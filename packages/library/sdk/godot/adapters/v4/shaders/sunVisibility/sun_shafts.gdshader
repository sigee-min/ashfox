shader_type canvas_item;
render_mode unshaded;

// Half-resolution volumetric light shafts and bilateral depth-rejecting upsample (#3048 Track B).
#include "sun_visibility.gdshaderinc"

uniform sampler2D depth_tex : filter_nearest;
uniform sampler2D sun_depth_atlas : filter_nearest;
uniform float sun_vis_ready = 0.0;
uniform vec4 sun_vis_tier = vec4(4.0, 8.0, 8.0, 2.0);
uniform vec4 cascade_ortho[4];
uniform vec4 cascade_splits = vec4(32.0, 90.0, 160.0, 220.0);
uniform mat4 cascade_matrices[4];
uniform vec4 cloud_shadow = vec4(220.0, 0.0, 0.0, 0.0);
uniform vec4 cloud_wind = vec4(1.0, 1.0, 0.0, 2.0);
uniform vec4 sun_vis_dir = vec4(0.0, 1.0, 0.0, 1.0);
uniform vec3 sun_vis_color = vec3(1.0);
uniform vec4 shaft_params = vec4(0.008, 0.72, 140.0, 0.35);
uniform mat4 inv_projection;
uniform mat4 camera_world;

vec3 reconstruct_world(vec2 uv, float depth_sample) {
	vec4 ndc = vec4(uv * 2.0 - 1.0, depth_sample * 2.0 - 1.0, 1.0);
	vec4 vp = inv_projection * ndc;
	vp /= max(abs(vp.w), 0.00001);
	return (camera_world * vp).xyz;
}

float sample_cascade_vis(vec3 wp, float view_dist_m, int count) {
	if (sun_vis_ready < 0.5 || count <= 0) {
		return 1.0;
	}
	int idx = count - 1;
	if (count > 1 && view_dist_m <= cascade_splits.x) { idx = 0; }
	else if (count > 2 && view_dist_m <= cascade_splits.y) { idx = 1; }
	else if (count > 3 && view_dist_m <= cascade_splits.z) { idx = 2; }
	vec4 sc = cascade_matrices[idx] * vec4(wp, 1.0);
	vec3 p = sc.xyz / max(sc.w, 0.00001);
	if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z < 0.0 || p.z > 1.0) {
		return 1.0;
	}
	vec2 atlas_uv = vec2((p.x + float(idx)) / float(max(count, 1)), p.y);
	float blocker01 = texture(sun_depth_atlas, atlas_uv).r;
	float span = max(cascade_ortho[idx].w - cascade_ortho[idx].z, 1.0);
	float bias = max(0.0004, (cascade_ortho[idx].x / 1024.0) / span);
	return p.z - bias <= blocker01 ? 1.0 : 0.0;
}

float ign(vec2 p) {
	return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void fragment() {
	float daylight = sun_vis_dir.w;
	int steps = int(sun_vis_tier.z + 0.5);
	int count = int(sun_vis_tier.w + 0.5);
	float ext = shaft_params.x;
	if (daylight <= 0.001 || steps <= 0 || ext <= 0.00001) {
		COLOR = vec4(0.0);
	} else {
		float raw_depth = texture(depth_tex, UV).r;
		vec3 cam_pos = (camera_world * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
		vec3 ray = reconstruct_world(UV, raw_depth) - cam_pos;
		float ray_len = max(length(ray), 0.0001);
		vec3 ray_dir = ray / ray_len;
		float march_dist = min(ray_len, shaft_params.z);
		vec3 sun_dir = normalize(sun_vis_dir.xyz);
		float phase = ashfoxSunVisHgPhase(dot(ray_dir, sun_dir), shaft_params.y);
		float step_len = march_dist / float(steps);
		float jitter = ign(FRAGCOORD.xy);
		int layers = int(cloud_wind.w + 0.5);
		float view_trans = 1.0;
		float scatter = 0.0;
		for (int i = 0; i < 16; i++) {
			if (i >= steps) { break; }
			float t = (float(i) + jitter) * step_len;
			vec3 wp = cam_pos + ray_dir * t;
			float vis = sample_cascade_vis(wp, t, count);
			float ct = ashfoxSunVisCloudTransmittance(wp, sun_dir, cloud_shadow.x, cloud_shadow.y, cloud_shadow.z, cloud_wind.z, cloud_shadow.w, cloud_wind.xy, layers);
			vec2 step_res = ashfoxSunVisShaftStep(vis, ct, phase, ext, step_len, view_trans);
			scatter += step_res.x;
			view_trans = step_res.y;
		}
		COLOR = vec4(sun_vis_color * scatter * daylight, clamp(1.0 - view_trans, 0.0, 1.0));
	}
}
