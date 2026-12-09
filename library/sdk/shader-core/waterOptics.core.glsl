// Physically based water optics: Beer-Lambert extinction, Schlick Fresnel, GGX + Toksvig.
vec3 ashfoxBeerLambert(vec3 extinctionPerMeter, float depthMeters) {
  return exp(-extinctionPerMeter * max(depthMeters, 0.0));
}

float ashfoxSchlickFresnel(float cosTheta, float f0, float fresnelMax) {
  float m = 1.0 - saturate(cosTheta);
  float m2 = m * m;
  return min(f0 + (1.0 - f0) * m2 * m2 * m, fresnelMax);
}

float ashfoxGgxToksvigSpec(vec3 n, vec3 v, vec3 l, float roughness, float viewDistMeters, vec2 toksvigDistGain) {
  float fade = saturate(viewDistMeters / max(toksvigDistGain.x, 0.001));
  float rough = saturate(roughness + toksvigDistGain.y * fade);
  float a = max(rough * rough, 0.002);
  float nl = dot(n, l);
  float nv = dot(n, v);
  vec3 hv = v + l;
  float hh = dot(hv, hv);
  if (nl <= 0.0 || nv <= 0.0 || hh <= 0.000001) {
    return 0.0;
  }
  float nh = saturate(dot(n, hv) / sqrt(hh));
  nl = min(nl, 1.0);
  nv = max(min(nv, 1.0), 0.0001);
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float k = a * 0.5;
  float vis = 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
  return a2 / (3.14159265 * d * d) * vis * nl;
}

float ashfoxSoftShoulderCap(float x, float shoulder, float cap) {
  if (x <= shoulder) {
    return x;
  }
  float range = max(cap - shoulder, 0.0001);
  return shoulder + range * (1.0 - exp(-(x - shoulder) / range));
}

vec3 ashfoxWaterIrradiance(vec3 skyIrradiance, vec3 sunIrradiance, float sunNdotL, vec3 extinctionPerMeter, float depthMeters) {
  vec3 transmit = ashfoxBeerLambert(extinctionPerMeter, depthMeters);
  return (skyIrradiance + sunIrradiance * saturate(sunNdotL)) * transmit;
}

float ashfoxWaterCaustics(vec2 worldXZ, float time, float strength, float depthMeters) {
  vec2 p = worldXZ * 0.35;
  float w1 = sin(p.x * 3.1 + time * 1.3) * cos(p.y * 2.7 - time * 0.9);
  float w2 = sin((p.x + p.y) * 4.3 - time * 1.7);
  float c = pow(saturate(0.5 + 0.25 * (w1 + w2)), 6.0);
  return c * strength * exp(-0.35 * max(depthMeters, 0.0));
}
