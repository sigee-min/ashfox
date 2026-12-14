#version 450
layout(local_size_x=8, local_size_y=8) in;
layout(set=0,binding=0) uniform sampler2D depth_map;
layout(set=0,binding=1,rgba16f) uniform image2D scene;
layout(set=0,binding=2,rgba16f) uniform image2D volume;
layout(set=0,binding=3,std430) readonly buffer Inputs {
	mat4 projection;
	mat4 inverse_projection;
	vec4 camera_height;
	vec4 sun_direction;
	vec4 sun_power;
	vec4 fog;
	vec4 settings;
	vec4 halos[];
};
layout(push_constant,std430) uniform Pass { ivec4 pass_id; };

// @ashfox:generated-start volume
// Generated from packages/library/sdk/shader-core/volume.core.glsl (gdshader); do not edit.
const int ranks[64] = int[64](2,38,20,9,41,5,48,19,32,11,57,50,18,55,15,62,53,43,26,1,34,27,39,8,21,13,37,63,45,6,51,30,47,58,7,22,12,23,60,0,35,25,42,54,49,31,40,17,52,14,4,33,16,3,56,10,29,59,46,28,61,36,24,44);

float ashfoxVolumeHaloIntegral(vec3 toLight, vec3 ray, float len, float radius) {
  float abscissa = dot(ray, toLight);
  float b2 = max(0.0, dot(toLight, toLight) - abscissa * abscissa);
  float r2 = radius * radius;
  if (b2 >= r2) { return 0.0; }
  float extent = sqrt(r2 - b2);
  float start = max(0.0, abscissa - extent);
  float end = min(len, abscissa + extent);
  if (start >= end) { return 0.0; }
  // Integrate the softened inverse-square field, subtracting its value at range.
  float core2 = max(0.04, r2 * 0.0025);
  float invB = inversesqrt(b2 + core2);
  float integral = (atan((end - abscissa) * invB) - atan((start - abscissa) * invB)) * invB;
  return max(0.0, integral - (end - start) / (r2 + core2));
}

// One height-fog march step. Return scattered energy and remaining transmission.
vec2 ashfoxVolumeStep(float maxTau, float logDensity, float transmission, float visibility) {
  float tau = maxTau * exp2(min(0.0, logDensity));
  float opacity = tau / (1.0 + 0.5 * tau);
  return vec2(transmission * opacity * visibility, transmission * (1.0 - opacity));
}

float ashfoxVolumeSolidAngle() {
  return 12.566371;
}

float ashfoxVolumePhase(float g, float alignment) {
  float phaseBase = 1.0 + g * g - 2.0 * g * alignment;
  return (1.0 - g * g) * inversesqrt(phaseBase) / (ashfoxVolumeSolidAngle() * phaseBase);
}

float ashfoxVolumeJitter(ivec2 pixel, float phase) {
  int rank = ranks[(pixel.y % 8) * 8 + pixel.x % 8];
  float noise = float(rank * 4 + 2) / 255.0;
  return 0.08 + 0.84 * noise + 0.12 * (fract(noise + phase) - 0.5);
}

float ashfoxVolumeHaloWeight(float integral, float density, vec3 offset) {
  return integral * density * exp(-density * length(offset));
}

// Above ten density halvings less than 1/1024 of the ground density remains.
float ashfoxVolumeClipFog(inout vec3 p, vec3 ray, float len, vec4 height, float falloff) {
  float cutoff = 6.931472;
  float h = dot(height, vec4(p, 1.0)) * falloff;
  float slope = dot(height.xyz, ray) * falloff;
  float endHeight = h + slope * len;
  if (min(h, endHeight) >= cutoff) { return 0.0; }
  if (max(h, endHeight) <= cutoff) { return len; }
  float crossing = (cutoff - h) / slope;
  if (slope > 0.0) { return crossing; }
  p += ray * crossing;
  return len - crossing;
}

// Initial log2 density and step, plus the capped optical depth per step.
vec3 ashfoxVolumeProfile(vec3 p, vec3 delta, vec4 height, float falloff, float opticalDepth) {
  float scale = -1.442695 * falloff;
  vec2 profile = vec2(dot(height, vec4(p, 1.0)), dot(height.xyz, delta)) * scale;
  return vec3(profile, min(opticalDepth, 2.0));
}
// @ashfox:generated-end volume

// RenderSceneData supplies the camera projection before Vulkan depth correction.
vec4 clip_point(vec2 uv, float depth) {
	return vec4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 1.0 - 2.0 * depth, 1.0);
}

vec3 view_point(vec2 uv, float depth) {
	vec4 p = inverse_projection * clip_point(uv, depth);
	return p.xyz / p.w;
}

// Keep both full rows for asymmetric and oblique projections.
float view_z(vec2 uv, float depth) {
	vec4 c = clip_point(uv, depth);
	vec2 zw = inverse_projection[0].zw * c.x + inverse_projection[1].zw * c.y
		+ inverse_projection[2].zw * c.z + inverse_projection[3].zw;
	return zw.x / zw.y;
}

// The compositor has resolved depth, without access to Godot's private shadow atlas.
float visibility(vec3 p) {
	for (int i=0; i<4; ++i) {
		vec3 q = p + sun_direction.xyz * (0.4 * exp2(float(i)));
		vec4 clip = projection * vec4(q,1.0);
		if (clip.w <= 0.0) break;
		vec2 uv = clip.xy / clip.w * vec2(0.5,-0.5) + 0.5;
		if (any(lessThan(uv,vec2(0))) || any(greaterThan(uv,vec2(1)))) break;
		float z = textureLod(depth_map,uv,0).r;
		if (view_z(uv,z) > q.z + 0.025) return 0.0;
	}
	return 1.0;
}

vec3 shafts(vec3 p, vec3 ray, float len, float jitter) {
	len = min(len,max(0.0,(settings.x+p.z)/max(-ray.z,0.0001)));
	len = ashfoxVolumeClipFog(p, ray, len, camera_height, fog.y);
	if (len <= 0.0) return vec3(0);
	float ds = len / settings.y;
	vec3 delta = ray * ds;
	p += delta * jitter;
	vec3 profile = ashfoxVolumeProfile(p, delta, camera_height, fog.y, fog.x * ds);
	float transmission = 1.0;
	float integral = 0.0;
	for (int i=0; i<int(settings.y); ++i) {
		vec2 value = ashfoxVolumeStep(profile.z,profile.x,transmission,visibility(p));
		integral += value.x;
		transmission = value.y;
		p += delta;
		profile.x += profile.y;
	}
	return sun_power.rgb * (integral * ashfoxVolumePhase(fog.z,dot(ray,sun_direction.xyz)));
}

vec3 local_lights(vec3 p, vec3 ray, float len) {
	vec3 sum = vec3(0);
	for (int i=0; i<int(settings.z); ++i) {
		vec4 sphere = halos[2*i];
		vec3 offset = sphere.xyz - p;
		float integral = ashfoxVolumeHaloIntegral(offset,ray,len,sphere.w);
		if (integral <= 0.0) continue;
		vec4 light = halos[2*i+1];
		sum += light.rgb * ashfoxVolumeHaloWeight(integral, light.a, offset);
	}
	return sum / ashfoxVolumeSolidAngle();
}

void integrate(ivec2 pixel) {
	vec2 uv = (vec2(pixel)+0.5)/vec2(imageSize(volume));
	float depth = textureLod(depth_map,uv,0).r;
	vec3 p = view_point(uv,1.0);
	vec3 endpoint = view_point(uv,depth);
	float len = length(endpoint-p);
	vec3 ray = (endpoint-p)/max(len,0.0001);
	vec3 sum = local_lights(p,ray,len);
	if (depth > 0.0 && sun_power.w > 0.0) {
		float jitter = ashfoxVolumeJitter(pixel, fog.w);
		sum += shafts(p,ray,len,jitter);
	}
	imageStore(volume,pixel,vec4(sum,min(-endpoint.z,65504.0)));
}

void composite(ivec2 pixel) {
	vec2 uv = (vec2(pixel)+0.5)/vec2(imageSize(scene));
	float depth = -view_z(uv,texelFetch(depth_map,pixel,0).r);
	vec2 at = uv * vec2(imageSize(volume)) - 0.5;
	vec4 sum = vec4(0);
	for (int i=0; i<4; ++i) {
		ivec2 shift = ivec2(i%2,i/2);
		ivec2 pos = clamp(ivec2(floor(at))+shift,ivec2(0),imageSize(volume)-1);
		vec4 sample_value = imageLoad(volume,pos);
		vec2 w = 1.0 - abs(fract(at)-vec2(shift));
		float weight = w.x*w.y/(1.0+abs(sample_value.w-depth)*4.0);
		sum += vec4(sample_value.xyz,1.0)*weight;
	}
	imageStore(scene,pixel,imageLoad(scene,pixel)+vec4(sum.xyz/max(sum.w,0.00001),0.0));
}

void main() {
	ivec2 pixel = ivec2(gl_GlobalInvocationID.xy);
	bool first = pass_id.x == 0;
	if (any(greaterThanEqual(pixel,first ? imageSize(volume) : imageSize(scene)))) return;
	if (first) integrate(pixel);
	else composite(pixel);
}
