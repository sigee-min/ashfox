shader_type sky;
// @ashfox:tuning

uniform vec3 zenith_color : source_color = vec3(0.28, 0.50, 0.79);
uniform vec3 horizon_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 haze_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 ground_color : source_color = vec3(0.28, 0.34, 0.42);
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform float cloud_cover : hint_range(0.0, 1.0) = ASHFOX_SKY_CLOUD_COVERAGE;
uniform float sky_time = 0.0;

float hash21(vec2 p) {
	vec3 p3 = fract(vec3(p.xyx) * 0.1031);
	p3 += dot(p3, p3.yzx + 33.33);
	return fract((p3.x + p3.y) * p3.z);
}

float noise2d(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
	float v = 0.0;
	float a = 0.5;
	for (int i = 0; i < 5; i++) {
		v += a * noise2d(p);
		p = p * 2.03 + vec2(11.7, 7.3);
		a *= 0.5;
	}
	return v;
}

float hg_phase(float cos_theta, float g) {
	float g2 = g * g;
	return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cos_theta, 0.001), 1.5));
}

float fbm2(vec2 p) {
	return 0.5 * noise2d(p) + 0.25 * noise2d(p * 2.03 + vec2(11.7, 7.3));
}

float cumulus_coarse_density(vec2 uv) {
	return fbm2(uv) * 0.72 + fbm2(uv * 2.35 + vec2(2.7, 4.1)) * 0.28;
}

float cumulus_density(vec2 uv) {
	vec2 warp = vec2(fbm(uv * 0.65), fbm(uv * 0.65 + vec2(5.2, 1.3))) * 0.32;
	float d = fbm(uv + warp);
	float puff = fbm((uv + warp) * 2.35 + vec2(2.7, 4.1));
	return d * 0.72 + puff * 0.28;
}

void sky() {
	vec3 dir = normalize(EYEDIR);
	float h = dir.y;
	float up = clamp(h, 0.0, 1.0);

	vec3 col = mix(horizon_color, zenith_color, 1.0 - exp(-up * ASHFOX_SKY_RAYLEIGH_ZENITH_POWER));
	col = mix(col, haze_color, exp(-up * ASHFOX_SKY_HORIZON_HAZE_FALLOFF) * ASHFOX_SKY_HORIZON_HAZE_STRENGTH);
	col = mix(col, mix(haze_color, ground_color, 0.45), smoothstep(0.0, -0.18, h));

	vec3 sdir = normalize(sun_dir);
	float sd_raw = clamp(dot(dir, sdir), -1.0, 1.0);
	float sd = max(sd_raw, 0.0);
	float mie = hg_phase(sd_raw, ASHFOX_SKY_MIE_ANISOTROPY);
	col += sun_color * (mie * ASHFOX_SKY_MIE_GLOW_STRENGTH + pow(sd, ASHFOX_SKY_SUN_HALO_WIDE_POWER) * ASHFOX_SKY_SUN_HALO_WIDE_GAIN + pow(sd, ASHFOX_SKY_SUN_HALO_CORE_POWER) * ASHFOX_SKY_SUN_HALO_CORE_GAIN);

	if (h > 0.0 && cloud_cover > 0.0) {
		vec2 base_uv = dir.xz / (h + 0.14);
		vec2 uv1 = base_uv * ASHFOX_SKY_CLOUD_LAYER1_SCALE + vec2(sky_time * ASHFOX_SKY_CLOUD_SPEED_X, sky_time * ASHFOX_SKY_CLOUD_SPEED_Z);
		float shape1 = cumulus_density(uv1);
		float thr1 = 0.65 - cloud_cover * 0.42;
		float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
		vec2 sun_step = normalize(sdir.xz + vec2(0.0001, 0.0)) * 0.12;
		float d_sun = cumulus_coarse_density(uv1 + sun_step);
		float self_shadow = smoothstep(-0.14, 0.14, d_sun - shape1);
		float under_shade = smoothstep(0.36, 0.78, shape1);
		vec3 cloud_top = mix(vec3(1.0, 0.99, 0.97), sun_color * 1.06, ASHFOX_SKY_CLOUD_WARM_TOP_MIX) * (1.0 + pow(sd, 4.0) * 0.35);
		vec3 cloud_shade = mix(vec3(0.44, 0.54, 0.70), zenith_color, 0.46) * 0.82;
		vec3 col1 = mix(cloud_top, cloud_shade, clamp(self_shadow * 0.66 + under_shade * 0.34, 0.0, 0.84));

		vec2 uv2 = base_uv * ASHFOX_SKY_CLOUD_LAYER2_SCALE + vec2(sky_time * ASHFOX_SKY_CLOUD_SPEED_X2, sky_time * ASHFOX_SKY_CLOUD_SPEED_Z2) + vec2(17.3, -9.1);
		float shape2 = fbm(uv2) * 0.65 + fbm(uv2 * 2.6 + vec2(5.7, 3.1)) * 0.35;
		float thr2 = 0.68 - cloud_cover * 0.38;
		float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
		vec3 col2 = mix(cloud_top * 0.98, cloud_shade * 1.08, smoothstep(0.42, 0.78, shape2));

		float fade = smoothstep(ASHFOX_SKY_CLOUD_HORIZON_FADE_MIN, ASHFOX_SKY_CLOUD_HORIZON_FADE_MAX, h);
		float cloud_alpha = clamp(max(c1, c2) * fade * ASHFOX_SKY_CLOUD_DENSITY_OPACITY, 0.0, 1.0);
		vec3 cloud_col = mix(col2, col1, smoothstep(0.05, 0.55, c1));
		col = mix(col, cloud_col, cloud_alpha);
	}

	float disc = smoothstep(ASHFOX_SKY_SUN_DISC_INNER_COS, ASHFOX_SKY_SUN_DISC_OUTER_COS, sd);
	col += sun_color * disc * ASHFOX_SKY_SUN_DISC_INTENSITY;
	COLOR = col;
}
