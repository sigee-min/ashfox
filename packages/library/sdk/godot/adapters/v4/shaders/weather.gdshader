shader_type spatial;
render_mode unshaded, blend_mix, depth_draw_never, cull_disabled;
uniform int mode;
uniform float clock_s;
uniform vec3 origin;
uniform vec3 velocity;
uniform float curl;
uniform vec2 half_size;
uniform vec4 tint;
uniform sampler2D columns : filter_nearest, repeat_disable;
uniform vec4 map_bounds;
uniform float span;
varying float opacity;
varying float phase;

float channel(uint id, uint lane) {
	uint x = ((id + 1u) ^ 0x9e3779b9u) * (0x45d9f3bu + lane * 0x119de1f3u);
	x = (x ^ (x >> 16u)) * 0x45d9f3bu;
	return float(x ^ (x >> 16u)) / 4294967296.0;
}

float weather_hash(vec2 p) {
	vec3 q = fract(p.xyx * 0.1031);
	q += dot(q, q.yzx + 33.33);
	return fract((q.x + q.y) * q.z);
}

float height_at(vec4 occ) {
	return map_bounds.z + (occ.r * 65280.0 + occ.g * 255.0) * map_bounds.w / 65535.0;
}

void vertex() {
	uint id = uint(INSTANCE_ID);
	vec4 seed = vec4(channel(id,0u), channel(id,1u), channel(id,2u), channel(id,3u));
	vec3 center;
	float scale = 0.82 + seed.w * 0.36;
	phase = seed.w;
	if (mode == 2) {
		float cycle = floor(clock_s / 0.36 + seed.w);
		phase = fract(clock_s / 0.36 + seed.w);
		float x = weather_hash(vec2(seed.x * 131.7 + cycle * 7.13, seed.y * 59.3 + 1.7));
		float z = weather_hash(vec2(seed.z * 97.1 + cycle * 11.37, seed.w * 43.9 + 3.1));
		vec2 uv = 0.04 + vec2(x,z) * 0.92;
		vec4 occ = textureLod(columns, uv, 0.0);
		center.xz = map_bounds.xy + uv * span;
		center.y = height_at(occ) + 0.04 + phase * (1.0 - phase) * 0.24;
		scale = 0.65 + phase * 0.95;
		opacity = occ.a * occ.b * sin(phase * PI);
	} else {
		vec3 box = vec3(30.0,20.0,30.0);
		vec3 raw = seed.xyz * box + velocity * clock_s;
		if (mode == 1) {
			float sway = clock_s * (1.1 + seed.w * 0.9) + seed.x * 29.0;
			raw.xz += vec2(sin(sway), cos(sway * 0.83 + seed.z * 19.0)) * curl * 0.65;
		}
		vec3 rel = mod(raw - origin, box);
		center = origin + rel;
		vec3 edge = min(rel / box, 1.0 - rel / box);
		vec4 occ = textureLod(columns, (center.xz - map_bounds.xy) / span, 0.0);
		opacity = smoothstep(0.0, 0.14, min(edge.x, min(edge.y, edge.z)));
		if (occ.a > 0.5 && center.y < height_at(occ) + 0.05) opacity = 0.0;
	}
	vec3 view = (MODELVIEW_MATRIX * vec4(center, 1.0)).xyz;
	vec2 offset = VERTEX.xy * half_size * scale * length(MODEL_MATRIX[1].xyz);
	vec3 delta = vec3(offset,0.0);
	if (mode == 0) {
		vec3 streak = normalize(mat3(MODELVIEW_MATRIX) * -velocity);
		vec3 side = cross(streak, normalize(-view));
		if (length(side) > 0.001) delta = normalize(side) * offset.x + streak * offset.y;
	}
	MODELVIEW_MATRIX = mat4(1.0);
	VERTEX = view + delta * step(0.001, opacity);
}

void fragment() {
	vec2 p = vec2(UV.x, 1.0 - UV.y) * 2.0 - 1.0;
	float mask = 1.0 - smoothstep(0.2, 1.0, length(p));
	if (mode == 0) {
		mask = (1.0 - smoothstep(0.15, 0.95, abs(p.x))) * (1.0 - smoothstep(0.35, 1.0, abs(p.y)));
	} else if (mode == 2) {
		float r = length(p * vec2(1.0, 1.35));
		float ring = (1.0 - smoothstep(0.62, 0.98, r)) * smoothstep(0.25, 0.58, r);
		float crown = 1.0 - smoothstep(0.15, 0.75, length(p - vec2(0.0,0.25)));
		mask = max(ring, crown * (1.0 - phase) * 0.8);
	}
	ALBEDO = tint.rgb * (0.9 + 0.1 * p.y);
	ALPHA = tint.a * opacity * mask;
}
