shader_type canvas_item;
render_mode unshaded, blend_disabled;

// @ashfox:post-defines

uniform sampler2D u_scene_color : filter_linear, repeat_disable;
uniform sampler2D u_depth_normal : filter_nearest, repeat_disable;
uniform sampler2D u_material : filter_nearest, repeat_disable;
uniform sampler2D u_emissive : filter_linear, repeat_disable;
uniform sampler2D u_gtao : filter_linear, repeat_disable;
uniform sampler2D u_ssr : filter_linear, repeat_disable;
uniform sampler2D u_bloom : filter_linear, repeat_disable;
uniform sampler2D u_history : filter_linear, repeat_disable;
uniform sampler2D u_velocity : filter_nearest, repeat_disable;
uniform sampler2D u_taa_history : filter_linear, repeat_disable;
uniform sampler2D u_luma : filter_nearest, repeat_disable;
uniform sampler2D u_exposure : filter_nearest, repeat_disable;
uniform sampler2D u_source : filter_linear, repeat_disable;
uniform sampler2D u_base : filter_linear, repeat_disable;

uniform mat4 u_proj;
uniform mat4 u_inv_proj;
uniform vec2 u_texel_size;
uniform vec2 u_jitter_uv = vec2(0.0);
uniform vec2 u_axis;
uniform int u_pass_mode = 6;
uniform int u_debug_view = 0;
uniform int u_directions = 6;
uniform int u_steps = 3;
uniform int u_ssr_steps = 24;
uniform float u_radius_m = 1.4;
uniform float u_power = 1.3;
uniform float u_max_dist_m = 32.0;
uniform float u_history_valid = 0.0;
uniform float u_history_alpha = 0.1;
uniform float u_taa_alpha = 0.08;
uniform int u_use_history = 1;
uniform int u_use_taa = 1;
uniform int u_use_auto_exposure = 0;
uniform int u_reset_exposure = 0;
uniform float u_threshold = 0.72;
uniform float u_knee = 0.35;
uniform float u_exposure_mul = 1.0;
uniform float u_manual_ev = 0.0;
uniform float u_key_value = 0.18;
uniform float u_comp_ev = 0.0;
uniform float u_min_ev = -4.0;
uniform float u_max_ev = 4.0;
uniform float u_bright_speed = 1.8;
uniform float u_dark_speed = 0.6;
uniform float u_dt_seconds = 0.0166667;
uniform float u_min_lum = 0.0001;
uniform float u_max_lum = 64.0;
uniform float u_vignette_weight = 0.35;
uniform float u_bloom_intensity = 0.22;
uniform float u_indirect_share = 0.65;
uniform int u_use_gtao = 1;
uniform int u_use_ssr = 1;
uniform int u_use_bloom = 1;
uniform int u_use_agx = 1;
uniform vec3 u_env_horizon = vec3(0.28, 0.36, 0.48);
uniform vec3 u_env_zenith = vec3(0.08, 0.14, 0.28);

// @ashfox:generated-start post
// Generated from packages/library/sdk/shader-core/post.core.glsl (gdshader); do not edit.
// Pure math post-processing kernels shared across Three, Godot, and Unity.
// Frame contract v1: positive view-space depth (m; <=0 means sky/miss), normalized view normal.

float ashfoxPostLuma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float ashfoxPostLinearizeDepth(float ndcDepth, float nearM, float farM, int convention) {
  if (convention == 3) {
    return max(0.0, ndcDepth);
  }
  if (convention == 2) {
    float zr = clamp(ndcDepth, 1e-6, 1.0);
    return (nearM * farM) / (nearM + zr * (farM - nearM));
  }
  float z = (convention == 0) ? (ndcDepth * 2.0 - 1.0) : ndcDepth;
  float denom = (convention == 0)
    ? (farM + nearM - z * (farM - nearM))
    : (farM - z * (farM - nearM));
  if (abs(denom) < 1e-6) {
    return farM;
  }
  return (convention == 0) ? (2.0 * nearM * farM) / denom : (nearM * farM) / denom;
}

vec3 ashfoxPostReconstructViewPos(vec2 uv, float viewDepthM, mat4 invProj) {
  vec4 clip = vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  vec4 view = ((invProj) * (clip));
  vec3 dir = view.xyz / max(abs(view.w), 1e-6);
  float scale = viewDepthM / max(abs(dir.z), 1e-6);
  return dir * scale;
}

vec3 ashfoxPostSafeNormalize(vec3 v) {
  float lenSq = dot(v, v);
  return lenSq > 1e-8 ? v * inversesqrt(lenSq) : vec3(0.0, 0.0, 1.0);
}

float ashfoxPostGtaoFalloff(float distM, float radiusM) {
  float start = radiusM * 0.6;
  return clamp((radiusM - distM) / max(radiusM - start, 1e-4), 0.0, 1.0);
}

float ashfoxPostGtaoSliceOccl(vec3 viewDir, vec3 delta, float radiusM, float bias) {
  float dist = length(delta);
  if (dist < 1e-4 || dist > radiusM) {
    return 0.0;
  }
  vec3 dir = delta / dist;
  float cosAngle = dot(viewDir, dir);
  float falloff = ashfoxPostGtaoFalloff(dist, radiusM);
  return clamp((cosAngle - bias) * falloff, 0.0, 1.0);
}

float ashfoxPostBilateralWeight(
  float depthCenter,
  float depthTap,
  vec3 normCenter,
  vec3 normTap,
  float depthSigmaM,
  float normPower
) {
  float dz = abs(depthCenter - depthTap);
  float wd = exp(-dz / max(depthSigmaM, 1e-4));
  float nd = clamp(dot(ashfoxPostSafeNormalize(normCenter), ashfoxPostSafeNormalize(normTap)), 0.0, 1.0);
  float wn = pow(nd, normPower);
  return wd * wn;
}

float ashfoxPostSsrEdgeFade(vec2 uv, float margin) {
  vec2 lo = smoothstep(vec2(0.0, 0.0), vec2(margin, margin), uv);
  vec2 hi = smoothstep(vec2(0.0, 0.0), vec2(margin, margin), vec2(1.0, 1.0) - uv);
  return lo.x * lo.y * hi.x * hi.y;
}

// Dielectric water Schlick Fresnel for IOR 1.333: F0 = ((1.333 - 1) / (1.333 + 1))^2 ≈ 0.0203732.
float ashfoxPostWaterFresnel(float cosTheta) {
  float f0 = 0.0203732;
  float m = 1.0 - clamp(cosTheta, 0.0, 1.0);
  float m2 = m * m;
  return f0 + (1.0 - f0) * m2 * m2 * m;
}

float ashfoxPostSsrWeight(
  float roughness,
  float puddleCoverage,
  float reflectMask,
  float cosTheta
) {
  float r = clamp(roughness, 0.0, 1.0);
  float p = clamp(puddleCoverage, 0.0, 1.0);
  float m = clamp(reflectMask, 0.0, 1.0);
  float gloss = smoothstep(0.58, 0.08, r);
  gloss *= gloss;
  float nfF0 = mix(0.04, 0.0203732, m);
  float nfOneMinus = clamp(1.0 - cosTheta, 0.0, 1.0);
  float nfF = nfF0 + (1.0 - nfF0) * pow(nfOneMinus, 5.0);
  float nfBase = max(gloss * 0.55 * (1.0 - step(0.58, r)), m * 0.9);
  float nonFilmW = clamp(nfBase * (0.22 + 0.78 * clamp(nfF * 3.5, 0.0, 1.0)), 0.0, 1.0);
  if (p <= 0.0) {
    return nonFilmW;
  }
  return clamp(mix(nonFilmW, ashfoxPostWaterFresnel(cosTheta), p), 0.0, 1.0);
}

float ashfoxPostSsrHitValid(
  float sceneDepthM,
  float rayDepthM,
  float thicknessM,
  float normalDotRay
) {
  if (sceneDepthM <= 0.0 || rayDepthM <= 0.0) {
    return 0.0;
  }
  float diff = rayDepthM - sceneDepthM;
  if (diff < 0.0 || diff > thicknessM) {
    return 0.0;
  }
  return normalDotRay < 0.1 ? 1.0 : 0.0;
}

vec3 ashfoxPostEnvMissRadiance(
  vec3 reflDir,
  vec3 horizonRgb,
  vec3 zenithRgb,
  float roughness
) {
  float up = clamp(reflDir.y * 0.5 + 0.5, 0.0, 1.0);
  float blur = mix(1.0, 0.5, clamp(roughness, 0.0, 1.0));
  vec3 sky = mix(horizonRgb, zenithRgb, pow(up, 0.85 * blur));
  float groundDim = mix(0.28, 1.0, smoothstep(-0.15, 0.15, reflDir.y));
  return sky * groundDim;
}

// Live world-space sky and storm-deck environment radiance matching worldSky.frag.glsl.
vec3 ashfoxPostStormEnvRadiance(
  vec3 worldReflDir,
  vec3 horizonRgb,
  vec3 zenithRgb,
  float storm,
  float cloudCover,
  float daylight,
  float roughness
) {
  float s = clamp(storm, 0.0, 1.0);
  float cov = clamp(cloudCover, 0.0, 1.0);
  float day = clamp(daylight, 0.0, 1.0);
  float h = clamp(worldReflDir.y, 0.0, 1.0);
  float blur = mix(1.0, 0.5, clamp(roughness, 0.0, 1.0));
  vec3 baseSky = mix(horizonRgb, zenithRgb, pow(max(h, 0.0), 0.75 * blur));
  float skyLum = ashfoxPostLuma(baseSky);
  vec3 desat = mix(baseSky, vec3(skyLum), s * 0.85);
  vec3 dayOvercast = mix(desat, vec3(skyLum * mix(0.88, 0.62, cov)), s * 0.45);
  float nightStorm = s * (1.0 - day);
  vec3 stormGlow = mix(
    vec3(0.085, 0.088, 0.095),
    vec3(0.16, 0.165, 0.178),
    smoothstep(0.0, 0.45, h)
  );
  vec3 liveSky = mix(dayOvercast, max(dayOvercast, stormGlow), nightStorm * 0.9);
  float groundDim = mix(0.28, 1.0, smoothstep(-0.15, 0.15, worldReflDir.y));
  return max(liveSky, vec3(0.0)) * groundDim;
}

vec3 ashfoxPostBloomThreshold(vec3 emissiveLinear, float threshold, float knee) {
  vec3 c = max(emissiveLinear, vec3(0.0));
  float br = max(c.r, max(c.g, c.b));
  float k = max(knee, 1e-4);
  float soft = clamp(br - threshold + k, 0.0, 2.0 * k);
  soft = (soft * soft) / (4.0 * k);
  float contrib = max(soft, br - threshold) / max(br, 1e-4);
  return c * max(contrib, 0.0);
}

float ashfoxPostKarisWeight(vec3 colorLinear) {
  return 1.0 / (1.0 + max(ashfoxPostLuma(max(colorLinear, vec3(0.0))), 0.0));
}

vec3 ashfoxPostClipAabb(vec3 minC, vec3 maxC, vec3 history) {
  vec3 center = 0.5 * (maxC + minC);
  vec3 extent = 0.5 * (maxC - minC) + vec3(1e-4);
  vec3 offset = history - center;
  vec3 unit = abs(offset / extent);
  float maxUnit = max(unit.x, max(unit.y, unit.z));
  return maxUnit > 1.0 ? center + offset / maxUnit : history;
}

float ashfoxPostHistoryWeight(
  float prevDepthM,
  float currDepthM,
  float baseAlpha,
  float historyValid
) {
  if (historyValid < 0.5 || prevDepthM <= 0.0 || currDepthM <= 0.0) {
    return 1.0;
  }
  float rel = abs(prevDepthM - currDepthM) / max(currDepthM, 0.25);
  return rel > 0.12 ? 1.0 : clamp(baseAlpha, 0.0, 1.0);
}

vec3 ashfoxPostAgxInset(vec3 c) {
  return vec3(
    dot(vec3(0.842479062253094, 0.0784335999999992, 0.0792237451477643), c),
    dot(vec3(0.0423282422610123, 0.878468636469772, 0.0791661274605434), c),
    dot(vec3(0.0423756549057051, 0.0784336, 0.879142973793104), c)
  );
}

vec3 ashfoxPostAgxOutset(vec3 c) {
  return vec3(
    dot(vec3(1.19687900512017, -0.0980208811401368, -0.0990297440797205), c),
    dot(vec3(-0.0528968517574562, 1.15190312990417, -0.0989611768448433), c),
    dot(vec3(-0.0529716355144438, -0.0980434501171241, 1.15107367264116), c)
  );
}

vec3 ashfoxPostAgxContrast(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
}

vec3 ashfoxPostAgxLinear(vec3 colorLinear, float exposureMul) {
  vec3 c = max(colorLinear * exposureMul, vec3(0.0));
  c = ashfoxPostAgxInset(c);
  c = max(c, vec3(1e-10));
  c = log2(c);
  c = (c - vec3(-12.47393)) / (4.026069 - (-12.47393));
  c = clamp(c, vec3(0.0), vec3(1.0));
  c = ashfoxPostAgxContrast(c);
  c = ashfoxPostAgxOutset(c);
  c = max(c, vec3(0.0));
  // Filmic AgX Punchy display look: anchored deep blacks, crisp midtones, smooth highlight roll-off.
  vec3 lin = clamp(pow(c, vec3(2.2)), vec3(0.0), vec3(1.0));
  lin = max(lin - vec3(0.002), vec3(0.0)) * 1.06;
  lin = pow(clamp(lin, vec3(0.0), vec3(1.0)), vec3(1.26));
  float luma = ashfoxPostLuma(lin);
  lin = max(mix(vec3(luma), lin, 1.18), vec3(0.0));
  return clamp(lin, vec3(0.0), vec3(1.0));
}

vec3 ashfoxPostLinearToSrgb(vec3 c) {
  vec3 lin = clamp(c, vec3(0.0), vec3(1.0));
  vec3 lo = lin * 12.92;
  vec3 hi = 1.055 * pow(max(lin, vec3(1e-8)), vec3(1.0 / 2.4)) - 0.055;
  return vec3(
    lin.r <= 0.0031308 ? lo.r : hi.r,
    lin.g <= 0.0031308 ? lo.g : hi.g,
    lin.b <= 0.0031308 ? lo.b : hi.b
  );
}

vec3 ashfoxPostApplyGtao(vec3 sceneLinear, vec3 emissiveLinear, float ao, float indirectShare) {
  float clampedAo = clamp(ao, 0.0, 1.0);
  vec3 base = max(sceneLinear - max(emissiveLinear, vec3(0.0)), vec3(0.0));
  float factor = mix(1.0, clampedAo, clamp(indirectShare, 0.0, 1.0));
  return base * factor + max(emissiveLinear, vec3(0.0));
}

vec3 ashfoxPostComposite(
  vec3 sceneLinear,
  vec3 emissiveLinear,
  float ao,
  vec3 ssrLinear,
  float ssrWeight,
  vec3 bloomLinear,
  float exposureMul,
  float bloomIntensity,
  float indirectShare,
  int applyAgx
) {
  vec3 lit = ashfoxPostApplyGtao(sceneLinear, emissiveLinear, ao, indirectShare);
  lit = mix(lit, max(ssrLinear, vec3(0.0)), clamp(ssrWeight, 0.0, 1.0));
  lit += max(bloomLinear, vec3(0.0)) * max(bloomIntensity, 0.0);
  if (applyAgx != 0) {
    return ashfoxPostAgxLinear(lit, exposureMul);
  }
  return clamp(lit * exposureMul, vec3(0.0), vec3(1.0));
}

// Phase 2 camera optics: auto-exposure metering, asymmetric adaptation, and TAA resolve.

float ashfoxPostLogLum(vec3 colorLinear, float minLum, float maxLum) {
  float luma = clamp(ashfoxPostLuma(max(colorLinear, vec3(0.0))), max(minLum, 1e-6), max(maxLum, 1e-5));
  return log(luma);
}

float ashfoxPostLuminanceWeight(vec2 uv, float sceneAlpha, float vignetteWeight) {
  if (sceneAlpha <= 0.01) {
    return 0.0;
  }
  vec2 centered = uv * 2.0 - 1.0;
  float r2 = dot(centered, centered);
  float center = exp(-r2 * 0.85);
  return mix(1.0, center, clamp(vignetteWeight, 0.0, 1.0));
}

float ashfoxPostTargetEv(
  float avgLogLum,
  float keyValue,
  float compEv,
  float minEv,
  float maxEv
) {
  float lum = max(exp(clamp(avgLogLum, -16.0, 16.0)), 1e-6);
  float rawEv = log2(max(keyValue, 1e-6) / lum) + compEv;
  return clamp(rawEv, minEv, maxEv);
}

float ashfoxPostAdaptEv(
  float currentEv,
  float targetEv,
  float dtSeconds,
  float brightSpeed,
  float darkSpeed,
  float minEv,
  float maxEv
) {
  float dt = max(dtSeconds, 0.0);
  float cur = clamp(currentEv, minEv, maxEv);
  float tgt = clamp(targetEv, minEv, maxEv);
  float speed = tgt < cur ? max(brightSpeed, 0.0) : max(darkSpeed, 0.0);
  float alpha = 1.0 - exp(-speed * dt);
  return clamp(cur + (tgt - cur) * alpha, minEv, maxEv);
}

vec2 ashfoxPostMotionUv(vec4 currClip, vec4 prevClip) {
  float cw = abs(currClip.w) > 1e-6 ? currClip.w : 1.0;
  float pw = abs(prevClip.w) > 1e-6 ? prevClip.w : 1.0;
  vec2 currNdc = currClip.xy / cw;
  vec2 prevNdc = prevClip.xy / pw;
  return (prevNdc - currNdc) * 0.5;
}

vec2 ashfoxPostReliefMotionUv(
  vec2 currViewDirXy,
  vec2 prevViewDirXy,
  float pomDepthM,
  float viewDirZ
) {
  float denom = max(abs(viewDirZ), 0.25);
  return (currViewDirXy - prevViewDirXy) * (pomDepthM / denom);
}

vec3 ashfoxPostRgbToYCoCg(vec3 c) {
  float y = dot(c, vec3(0.25, 0.5, 0.25));
  float co = dot(c, vec3(0.5, 0.0, -0.5));
  float cg = dot(c, vec3(-0.25, 0.5, -0.25));
  return vec3(y, co, cg);
}

vec3 ashfoxPostYCoCgToRgb(vec3 ycocg) {
  float y = ycocg.x;
  float co = ycocg.y;
  float cg = ycocg.z;
  return max(vec3(y + co - cg, y + cg, y - co - cg), vec3(0.0));
}

float ashfoxPostTaaExposureWeight(float prevExpMul, float currExpMul, float baseAlpha) {
  float p = max(prevExpMul, 1e-6);
  float c = max(currExpMul, 1e-6);
  float jump = abs(log2(c / p));
  float relax = clamp(jump * 0.5, 0.0, 1.0);
  return clamp(mix(baseAlpha, 1.0, relax), 0.0, 1.0);
}

vec3 ashfoxPostCompensateExposure(vec3 colorLinear, float prevExpMul, float currExpMul) {
  float ratio = clamp(max(currExpMul, 1e-6) / max(prevExpMul, 1e-6), 0.25, 4.0);
  return max(colorLinear * ratio, vec3(0.0));
}

float ashfoxPostTaaAlpha(
  float baseAlpha,
  float reactiveWeight,
  float reliefWeight,
  float prevDepthM,
  float currDepthM,
  float prevExpMul,
  float currExpMul,
  float historyValid,
  int outOfBounds
) {
  if (historyValid < 0.5 || outOfBounds != 0) {
    return 1.0;
  }
  if ((prevDepthM <= 0.0) != (currDepthM <= 0.0)) {
    return 1.0;
  }
  if (currDepthM > 0.0 && prevDepthM > 0.0) {
    float relDepth = abs(prevDepthM - currDepthM) / max(currDepthM, 0.25);
    if (relDepth > 0.1) {
      return 1.0;
    }
  }
  float expAlpha = ashfoxPostTaaExposureWeight(prevExpMul, currExpMul, baseAlpha);
  float reactive = clamp(reactiveWeight, 0.0, 1.0);
  float relief = clamp(reliefWeight, 0.0, 1.0) * 0.45;
  return clamp(max(expAlpha, max(reactive, relief)), 0.03, 1.0);
}

vec3 ashfoxPostTaaResolve(
  vec3 currLinear,
  vec3 prevLinear,
  vec3 minYCoCg,
  vec3 maxYCoCg,
  float alpha
) {
  vec3 prevY = ashfoxPostRgbToYCoCg(max(prevLinear, vec3(0.0)));
  vec3 clampedY = ashfoxPostClipAabb(minYCoCg, maxYCoCg, prevY);
  vec3 clampedRgb = ashfoxPostYCoCgToRgb(clampedY);
  return max(mix(clampedRgb, max(currLinear, vec3(0.0)), clamp(alpha, 0.0, 1.0)), vec3(0.0));
}
// @ashfox:generated-end post

float _ashfox_hash12(vec2 p) {
	vec3 p3 = fract(vec3(p.xyx) * 0.1031);
	p3 += dot(p3, p3.yzx + 33.33);
	return fract((p3.x + p3.y) * p3.z);
}

vec2 _ashfox_project_uv(vec3 view_pos) {
	vec4 clip = u_proj * vec4(view_pos, 1.0);
	if (abs(clip.w) < 1e-5) {
		return vec2(-1.0);
	}
	return (clip.xy / clip.w) * 0.5 + 0.5;
}

vec4 _ashfox_pass_gtao(vec2 uv, vec2 frag_xy) {
	vec4 dn = texture(u_depth_normal, uv);
	float depth_m = dn.a;
	if (depth_m <= 0.0) {
		return vec4(1.0, 0.0, 0.0, 1.0);
	}
	vec4 mat = texture(u_material, uv);
	vec4 em = texture(u_emissive, uv);
	if (mat.b > 0.5 || em.a > 0.5) {
		return vec4(1.0, depth_m, 0.0, 1.0);
	}
	vec3 view_pos = ashfoxPostReconstructViewPos(uv, depth_m, u_inv_proj);
	vec3 view_normal = ashfoxPostSafeNormalize(dn.rgb);
	float noise = _ashfox_hash12(frag_xy);
	float radius_px = clamp((u_radius_m / max(depth_m, 0.5)) * (0.5 / max(u_texel_size.y, 1e-4)), 2.0, 40.0);
	float occ_sum = 0.0;
	float weight_sum = 0.0;
	float dirs = float(max(u_directions, 1));
	float steps = float(max(u_steps, 1));
	for (int d = 0; d < 8; d++) {
		if (d >= u_directions) {
			break;
		}
		float angle = (float(d) + noise) * (3.14159265 / dirs);
		vec2 dir2 = vec2(cos(angle), sin(angle));
		for (int s = 1; s <= 4; s++) {
			if (s > u_steps) {
				break;
			}
			float frac_s = (float(s) - 0.35 + noise * 0.25) / steps;
			vec2 offset_uv = dir2 * (radius_px * frac_s) * u_texel_size;
			vec2 uv_pos = clamp(uv + offset_uv, vec2(0.0), vec2(1.0));
			vec2 uv_neg = clamp(uv - offset_uv, vec2(0.0), vec2(1.0));
			vec4 dn_pos = texture(u_depth_normal, uv_pos);
			vec4 dn_neg = texture(u_depth_normal, uv_neg);
			if (dn_pos.a > 0.0) {
				vec3 delta = ashfoxPostReconstructViewPos(uv_pos, dn_pos.a, u_inv_proj) - view_pos;
				float nd = max(dot(view_normal, ashfoxPostSafeNormalize(delta)), 0.0);
				occ_sum += ashfoxPostGtaoSliceOccl(view_normal, delta, u_radius_m, 0.08) * (0.5 + 0.5 * nd);
				weight_sum += 1.0;
			}
			if (dn_neg.a > 0.0) {
				vec3 delta = ashfoxPostReconstructViewPos(uv_neg, dn_neg.a, u_inv_proj) - view_pos;
				float nd = max(dot(view_normal, ashfoxPostSafeNormalize(delta)), 0.0);
				occ_sum += ashfoxPostGtaoSliceOccl(view_normal, delta, u_radius_m, 0.08) * (0.5 + 0.5 * nd);
				weight_sum += 1.0;
			}
		}
	}
	float ao = weight_sum > 0.0 ? 1.0 - clamp(occ_sum / weight_sum * 1.45, 0.0, 0.92) : 1.0;
	ao = pow(clamp(ao * mat.a, 0.0, 1.0), u_power);
	return vec4(ao, depth_m, 0.0, 1.0);
}

vec4 _ashfox_pass_gtao_blur(vec2 uv) {
	vec4 center_gtao = texture(u_gtao, uv);
	vec4 center_dn = texture(u_depth_normal, uv);
	if (center_dn.a <= 0.0) {
		return vec4(1.0, 0.0, 0.0, 1.0);
	}
	float sum = center_gtao.r;
	float total = 1.0;
	float sigma_m = max(0.35, center_dn.a * 0.06);
	for (int i = -2; i <= 2; i++) {
		if (i == 0) {
			continue;
		}
		vec2 tap_uv = clamp(uv + u_axis * u_texel_size * float(i), vec2(0.0), vec2(1.0));
		vec4 tap_dn = texture(u_depth_normal, tap_uv);
		if (tap_dn.a <= 0.0) {
			continue;
		}
		float w = ashfoxPostBilateralWeight(center_dn.a, tap_dn.a, center_dn.rgb, tap_dn.rgb, sigma_m, 8.0);
		w *= (abs(i) == 1) ? 0.72 : 0.35;
		sum += texture(u_gtao, tap_uv).r * w;
		total += w;
	}
	return vec4(sum / max(total, 1e-4), center_dn.a, 0.0, 1.0);
}

vec4 _ashfox_pass_ssr(vec2 uv) {
	vec4 dn = texture(u_depth_normal, uv);
	if (dn.a <= 0.0) {
		return vec4(0.0);
	}
	vec4 mat = texture(u_material, uv);
	vec3 view_pos = ashfoxPostReconstructViewPos(uv, dn.a, u_inv_proj);
	vec3 view_norm = ashfoxPostSafeNormalize(dn.rgb);
	vec3 view_dir = ashfoxPostSafeNormalize(view_pos);
	float cos_theta = max(dot(-view_dir, view_norm), 0.0);
	float refl_w = ashfoxPostSsrWeight(mat.r, mat.g, mat.b, cos_theta);
	if (refl_w < 0.015) {
		return vec4(0.0);
	}
	vec3 refl_dir = reflect(view_dir, view_norm);
	vec3 env_miss = ashfoxPostEnvMissRadiance(refl_dir, u_env_horizon, u_env_zenith, mat.r) * 0.45;
	vec3 curr = env_miss;
	float hit_conf = 0.0;
	if (refl_dir.z < 0.95) {
		float step_len = u_max_dist_m / float(max(u_ssr_steps, 1));
		float thickness_m = max(0.35, step_len * 1.45);
		vec3 ray_pos = view_pos + view_norm * max(0.04, dn.a * 0.004);
		for (int i = 1; i <= 40; i++) {
			if (i > u_ssr_steps) {
				break;
			}
			float t = (float(i) - 0.5) * step_len * (0.65 + 0.7 * float(i) / float(max(u_ssr_steps, 1)));
			vec3 sample_pos = ray_pos + refl_dir * t;
			float ray_depth_m = -sample_pos.z;
			if (ray_depth_m <= 0.05) {
				break;
			}
			vec2 hit_uv = _ashfox_project_uv(sample_pos);
			if (hit_uv.x < 0.0 || hit_uv.x > 1.0 || hit_uv.y < 0.0 || hit_uv.y > 1.0) {
				break;
			}
			vec4 hit_dn = texture(u_depth_normal, hit_uv);
			float valid = ashfoxPostSsrHitValid(hit_dn.a, ray_depth_m, thickness_m, dot(ashfoxPostSafeNormalize(hit_dn.rgb), refl_dir));
			if (valid > 0.5) {
				float fade = ashfoxPostSsrEdgeFade(hit_uv, 0.08);
				curr = mix(env_miss, texture(u_scene_color, hit_uv).rgb, fade);
				hit_conf = fade;
				break;
			}
		}
	}
	vec3 resolved = curr;
	if (u_use_history != 0 && u_history_valid > 0.5) {
		vec4 prev = texture(u_history, uv);
		vec3 n0 = texture(u_scene_color, clamp(uv + vec2(u_texel_size.x, 0.0), vec2(0.0), vec2(1.0))).rgb;
		vec3 n1 = texture(u_scene_color, clamp(uv - vec2(u_texel_size.x, 0.0), vec2(0.0), vec2(1.0))).rgb;
		vec3 n2 = texture(u_scene_color, clamp(uv + vec2(0.0, u_texel_size.y), vec2(0.0), vec2(1.0))).rgb;
		vec3 n3 = texture(u_scene_color, clamp(uv - vec2(0.0, u_texel_size.y), vec2(0.0), vec2(1.0))).rgb;
		vec3 min_c = min(curr, min(min(n0, n1), min(n2, n3)));
		vec3 max_c = max(curr, max(max(n0, n1), max(n2, n3)));
		vec3 clamped_prev = ashfoxPostClipAabb(min_c, max_c, prev.rgb);
		float alpha = ashfoxPostHistoryWeight(prev.a > 0.0 ? dn.a : 0.0, dn.a, u_history_alpha, u_history_valid);
		resolved = mix(clamped_prev, curr, alpha);
	}
	return vec4(resolved, refl_w * (0.18 + 0.82 * hit_conf));
}

vec4 _ashfox_pass_bloom_down(vec2 uv) {
	vec2 o = u_texel_size;
	vec3 c0 = texture(u_source, uv).rgb;
	vec3 c1 = texture(u_source, clamp(uv + vec2(-o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
	vec3 c2 = texture(u_source, clamp(uv + vec2(o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
	vec3 c3 = texture(u_source, clamp(uv + vec2(-o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
	vec3 c4 = texture(u_source, clamp(uv + vec2(o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
	float w0 = ashfoxPostKarisWeight(c0) * 0.4;
	float w1 = ashfoxPostKarisWeight(c1) * 0.15;
	float w2 = ashfoxPostKarisWeight(c2) * 0.15;
	float w3 = ashfoxPostKarisWeight(c3) * 0.15;
	float w4 = ashfoxPostKarisWeight(c4) * 0.15;
	float sum_w = max(w0 + w1 + w2 + w3 + w4, 1e-4);
	return vec4((c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3 + c4 * w4) / sum_w, 1.0);
}

vec4 _ashfox_pass_bloom_up(vec2 uv) {
	vec2 o = u_texel_size * 1.25;
	vec3 s = texture(u_source, uv).rgb * 4.0;
	s += texture(u_source, clamp(uv + vec2(-o.x, 0.0), vec2(0.0), vec2(1.0))).rgb * 2.0;
	s += texture(u_source, clamp(uv + vec2(o.x, 0.0), vec2(0.0), vec2(1.0))).rgb * 2.0;
	s += texture(u_source, clamp(uv + vec2(0.0, -o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
	s += texture(u_source, clamp(uv + vec2(0.0, o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
	s += texture(u_source, clamp(uv + vec2(-o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
	s += texture(u_source, clamp(uv + vec2(o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
	s += texture(u_source, clamp(uv + vec2(-o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
	s += texture(u_source, clamp(uv + vec2(o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
	return vec4(texture(u_base, uv).rgb + s * (1.0 / 16.0), 1.0);
}

vec4 _ashfox_pass_luma_init(vec2 uv) {
	vec2 o = u_texel_size;
	float sum_log = 0.0;
	float sum_w = 0.0;
	for (int y = 0; y < 2; y++) {
		for (int x = 0; x < 2; x++) {
			vec2 suv = clamp(uv + vec2(float(x) - 0.5, float(y) - 0.5) * o, vec2(0.0), vec2(1.0));
			vec4 s = texture(u_scene_color, suv);
			float w = ashfoxPostLuminanceWeight(suv, s.a, u_vignette_weight);
			if (w > 0.0) {
				sum_log += ashfoxPostLogLum(s.rgb, u_min_lum, u_max_lum) * w;
				sum_w += w;
			}
		}
	}
	return vec4(sum_log, sum_w, 0.0, 1.0);
}

vec4 _ashfox_pass_luma_down(vec2 uv) {
	vec2 sum = vec2(0.0);
	for (int y = -2; y < 2; y++) {
		for (int x = -2; x < 2; x++) {
			vec2 suv = clamp(uv + (vec2(float(x), float(y)) + 0.5) * u_texel_size, vec2(0.0), vec2(1.0));
			sum += texture(u_luma, suv).rg;
		}
	}
	return vec4(sum, 0.0, 1.0);
}

vec4 _ashfox_pass_luma_adapt() {
	if (u_use_auto_exposure == 0) {
		float mul = exp2(u_manual_ev);
		return vec4(u_manual_ev, u_manual_ev, mul, mul);
	}
	vec2 luma = texture(u_luma, vec2(0.5)).rg;
	float avg_log = luma.g > 1e-4 ? (luma.r / luma.g) : log(max(u_key_value, 1e-4));
	float target_ev = ashfoxPostTargetEv(avg_log, u_key_value, u_comp_ev, u_min_ev, u_max_ev);
	vec4 prev = texture(u_exposure, vec2(0.5));
	float adapted_ev = u_reset_exposure != 0
		? target_ev
		: ashfoxPostAdaptEv(prev.r, target_ev, u_dt_seconds, u_bright_speed, u_dark_speed, u_min_ev, u_max_ev);
	float prev_mul = u_reset_exposure != 0 ? exp2(target_ev) : max(prev.b, 1e-6);
	return vec4(adapted_ev, target_ev, exp2(adapted_ev), prev_mul);
}

vec4 _ashfox_pass_taa(vec2 uv) {
	vec2 curr_uv = clamp(uv + u_jitter_uv, vec2(0.0), vec2(1.0));
	vec3 curr = max(texture(u_scene_color, curr_uv).rgb, vec3(0.0));
	float curr_depth = texture(u_depth_normal, uv).a;
	if (u_use_taa == 0 || u_history_valid < 0.5) {
		return vec4(curr, curr_depth);
	}
	vec2 best_uv = uv;
	float best_depth = curr_depth > 0.0 ? curr_depth : 1e6;
	vec3 cy0 = ashfoxPostRgbToYCoCg(curr);
	float kw0 = ashfoxPostKarisWeight(curr);
	vec3 m1 = cy0 * kw0;
	vec3 m2 = cy0 * cy0 * kw0;
	float w_sum = kw0;
	vec3 min_y = cy0;
	vec3 max_y = cy0;
	vec2 ofs_x = vec2(u_texel_size.x, 0.0);
	vec2 ofs_y = vec2(0.0, u_texel_size.y);
	vec2 uv0 = clamp(uv - ofs_x, vec2(0.0), vec2(1.0));
	vec2 uv1 = clamp(uv + ofs_x, vec2(0.0), vec2(1.0));
	vec2 uv2 = clamp(uv - ofs_y, vec2(0.0), vec2(1.0));
	vec2 uv3 = clamp(uv + ofs_y, vec2(0.0), vec2(1.0));
	float d0 = texture(u_depth_normal, uv0).a;
	if (d0 > 0.0 && d0 < best_depth) { best_depth = d0; best_uv = uv0; }
	float d1 = texture(u_depth_normal, uv1).a;
	if (d1 > 0.0 && d1 < best_depth) { best_depth = d1; best_uv = uv1; }
	float d2 = texture(u_depth_normal, uv2).a;
	if (d2 > 0.0 && d2 < best_depth) { best_depth = d2; best_uv = uv2; }
	float d3 = texture(u_depth_normal, uv3).a;
	if (d3 > 0.0 && d3 < best_depth) { best_depth = d3; best_uv = uv3; }
	vec3 c0 = max(texture(u_scene_color, clamp(curr_uv - ofs_x, vec2(0.0), vec2(1.0))).rgb, vec3(0.0));
	vec3 c1 = max(texture(u_scene_color, clamp(curr_uv + ofs_x, vec2(0.0), vec2(1.0))).rgb, vec3(0.0));
	vec3 c2 = max(texture(u_scene_color, clamp(curr_uv - ofs_y, vec2(0.0), vec2(1.0))).rgb, vec3(0.0));
	vec3 c3 = max(texture(u_scene_color, clamp(curr_uv + ofs_y, vec2(0.0), vec2(1.0))).rgb, vec3(0.0));
	vec3 y0 = ashfoxPostRgbToYCoCg(c0); float k0 = ashfoxPostKarisWeight(c0);
	vec3 y1 = ashfoxPostRgbToYCoCg(c1); float k1 = ashfoxPostKarisWeight(c1);
	vec3 y2 = ashfoxPostRgbToYCoCg(c2); float k2 = ashfoxPostKarisWeight(c2);
	vec3 y3 = ashfoxPostRgbToYCoCg(c3); float k3 = ashfoxPostKarisWeight(c3);
	m1 += y0 * k0 + y1 * k1 + y2 * k2 + y3 * k3;
	m2 += y0 * y0 * k0 + y1 * y1 * k1 + y2 * y2 * k2 + y3 * y3 * k3;
	w_sum += k0 + k1 + k2 + k3;
	min_y = min(min_y, min(min(y0, y1), min(y2, y3)));
	max_y = max(max_y, max(max(y0, y1), max(y2, y3)));
	vec3 mu = m1 / max(w_sum, 1e-4);
	vec3 sigma = sqrt(max(m2 / max(w_sum, 1e-4) - mu * mu, vec3(0.0)));
	vec3 box_min = max(min_y, mu - sigma * 1.25);
	vec3 box_max = min(max_y, mu + sigma * 1.25);
	vec4 vel = texture(u_velocity, best_uv);
	vec2 prev_uv = uv + vel.xy;
	int oob = (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0) ? 1 : 0;
	vec4 hist = oob == 0 ? texture(u_taa_history, prev_uv) : vec4(curr, curr_depth);
	vec4 exp_state = texture(u_exposure, vec2(0.5));
	float alpha = ashfoxPostTaaAlpha(u_taa_alpha, vel.b, vel.a, hist.a, curr_depth, exp_state.a, exp_state.b, u_history_valid, oob);
	return vec4(ashfoxPostTaaResolve(curr, hist.rgb, box_min, box_max, alpha), curr_depth);
}

void fragment() {
	if (u_pass_mode == 0) {
		COLOR = _ashfox_pass_gtao(UV, FRAGCOORD.xy);
	} else if (u_pass_mode == 1) {
		COLOR = _ashfox_pass_gtao_blur(UV);
	} else if (u_pass_mode == 2) {
		COLOR = _ashfox_pass_ssr(UV);
	} else if (u_pass_mode == 3) {
		vec4 em = texture(u_emissive, UV);
		COLOR = vec4(ashfoxPostBloomThreshold(em.rgb * em.a, u_threshold, u_knee), 1.0);
	} else if (u_pass_mode == 4) {
		COLOR = _ashfox_pass_bloom_down(UV);
	} else if (u_pass_mode == 5) {
		COLOR = _ashfox_pass_bloom_up(UV);
	} else if (u_pass_mode == 7) {
		COLOR = _ashfox_pass_luma_init(UV);
	} else if (u_pass_mode == 8) {
		COLOR = _ashfox_pass_luma_down(UV);
	} else if (u_pass_mode == 9) {
		COLOR = _ashfox_pass_luma_adapt();
	} else if (u_pass_mode == 10) {
		COLOR = _ashfox_pass_taa(UV);
	} else {
		vec4 scene = texture(u_scene_color, UV);
		vec4 dn = texture(u_depth_normal, UV);
		vec4 mat = texture(u_material, UV);
		vec4 em = texture(u_emissive, UV);
		float ao = u_use_gtao != 0 ? texture(u_gtao, UV).r : 1.0;
		vec4 ssr = u_use_ssr != 0 ? texture(u_ssr, UV) : vec4(0.0);
		vec3 bloom = u_use_bloom != 0 ? texture(u_bloom, UV).rgb : vec3(0.0);
		if (u_debug_view == 1) {
			float d = dn.a > 0.0 ? clamp(dn.a / 80.0, 0.0, 1.0) : 0.0;
			COLOR = vec4(ashfoxPostLinearToSrgb(vec3(d)), 1.0);
		} else if (u_debug_view == 2) {
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(dn.rgb * 0.5 + 0.5, 0.0, 1.0)), 1.0);
		} else if (u_debug_view == 3) {
			COLOR = vec4(ashfoxPostLinearToSrgb(vec3(mat.r)), 1.0);
		} else if (u_debug_view == 4) {
			COLOR = vec4(ashfoxPostLinearToSrgb(vec3(mat.g)), 1.0);
		} else if (u_debug_view == 5) {
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(em.rgb * em.a, 0.0, 1.0)), 1.0);
		} else if (u_debug_view == 6) {
			COLOR = vec4(ashfoxPostLinearToSrgb(vec3(ao)), 1.0);
		} else if (u_debug_view == 7) {
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(ssr.rgb * ssr.a, 0.0, 1.0)), 1.0);
		} else if (u_debug_view == 8) {
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(bloom, 0.0, 1.0)), 1.0);
		} else if (u_debug_view == 9) {
			vec4 hist = texture(u_history, UV);
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(hist.rgb, 0.0, 1.0)), 1.0);
		} else if (u_debug_view == 10) {
			vec4 vel = texture(u_velocity, UV);
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(vec3(abs(vel.xy) * 20.0, 0.0), 0.0, 1.0)), 1.0);
		} else if (u_debug_view == 11) {
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(texture(u_taa_history, UV).rgb, 0.0, 1.0)), 1.0);
		} else if (u_debug_view == 12) {
			vec4 vel = texture(u_velocity, UV);
			COLOR = vec4(ashfoxPostLinearToSrgb(clamp(vec3(vel.b, vel.a, 0.0), 0.0, 1.0)), 1.0);
		} else {
			vec3 base_lin = u_use_taa != 0 ? texture(u_taa_history, UV).rgb : scene.rgb;
			float exp_mul = u_use_auto_exposure != 0 ? texture(u_exposure, vec2(0.5)).b : u_exposure_mul;
			vec3 lin = ashfoxPostComposite(
				base_lin,
				em.rgb * em.a,
				ao,
				ssr.rgb,
				ssr.a,
				bloom,
				exp_mul,
				u_bloom_intensity,
				u_indirect_share,
				u_use_agx
			);
			COLOR = vec4(ashfoxPostLinearToSrgb(lin), scene.a);
		}
	}
}
