// Physically based water optics: Beer-Lambert extinction, sun/sky irradiance, Schlick Fresnel, GGX + Toksvig.
vec3 ashfoxBeerLambert(vec3 extinctionPerMeter, float depthMeters) {
  return exp(-extinctionPerMeter * max(depthMeters, 0.0));
}

// Per-channel Beer-Lambert transmittance over the view and refracted sun paths.
vec3 ashfoxWaterTransmittance(vec3 rgbExtinction, float viewPathM, float sunPathM) {
  vec3 ext = max(rgbExtinction, ashfoxVec3(0.0));
  return exp(-ext * (max(viewPathM, 0.0) + max(sunPathM, 0.0)));
}

// Single-scatter equilibrium radiance from scatter albedo and sun/sky irradiance.
vec3 ashfoxWaterSingleScatter(vec3 scatterAlbedo, vec3 sunIrradiance, vec3 skyIrradiance) {
  return max(scatterAlbedo, ashfoxVec3(0.0)) * (max(skyIrradiance, ashfoxVec3(0.0)) + max(sunIrradiance, ashfoxVec3(0.0)));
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

vec3 softShoulderCap(vec3 col, float cap) {
  float lum = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  float knee = 0.78;
  if (lum <= knee) {
    return col;
  }
  float excess = lum - knee;
  float span = cap - knee;
  float compressed = knee + span * (excess / (excess + span));
  return col * (compressed / lum);
}

vec2 waterOpticalDepths(vec3 surfaceWorld, vec3 bedWorld) {
  vec3 waterPath = bedWorld - surfaceWorld;
  return vec2(sqrt(dot(waterPath, waterPath)), max(-waterPath.y, 0.0));
}

vec3 waterBedCausticLight(vec3 caustics, vec3 sunIrrad, vec3 extinction, float viewPathM) {
  return caustics * sunIrrad * ashfoxBeerLambert(extinction, viewPathM);
}

vec3 ashfoxWaterSkyFallback(vec3 dir, vec3 sunDir, vec3 horizonColor, vec3 skyColor, vec3 sunColor) {
  float h = clamp(dir.y, 0.0, 1.0);
  vec3 skyCol = mix(horizonColor, skyColor, pow(h, 0.55));
  float sunDot = max(dot(normalize(dir), sunDir), 0.0);
  return skyCol + sunColor * (pow(sunDot, 220.0) * 1.45 + pow(sunDot, 16.0) * 0.16);
}

float ashfoxWaterReflectionAccess(float skyAccess) {
  return smoothstep(0.25, 0.35, skyAccess);
}

// Solar irradiance reaching the water: fades through civil twilight and is exactly zero at night.
vec3 ashfoxSunIrradiance(vec3 sunColor, float sunHeight) {
  return sunColor * smoothstep(-0.04, 0.25, sunHeight);
}

vec3 ashfoxWaterIrradiance(vec3 skyIrradiance, vec3 sunIrradiance, float sunNdotL) {
  return skyIrradiance + sunIrradiance * saturate(sunNdotL);
}

vec3 ashfoxWaterExtinction(vec3 riverExtinction, vec3 marineExtinction, float marine, float clarity01) {
  return mix(riverExtinction, marineExtinction, saturate(marine)) * (1.35 - 0.85 * saturate(clarity01));
}

vec3 ashfoxWaterInScatter(vec3 shallowScatter, vec3 deepScatter, vec3 irradiance, vec3 transmit) {
  return mix(deepScatter, shallowScatter, saturate(transmit.y)) * irradiance;
}

vec3 ashfoxBeerLambertBody(vec3 background, vec3 inScatter, vec3 transmit) {
  return background * transmit + inScatter * (1.0 - transmit);
}

vec3 ashfoxWaterSss(vec3 v, vec3 l, vec3 sunIrradiance, vec3 tint, float weight) {
  vec3 lift = l + vec3(0.0, 0.35, 0.0);
  float liftLen = max(sqrt(dot(lift, lift)), 0.0001);
  float core = saturate(dot(-v, l));
  float halo = saturate(dot(-v, lift) / liftLen);
  float phase = core * core * core * core * 0.68 + pow(halo, 2.5) * 0.32;
  return tint * sunIrradiance * (phase * max(weight, 0.0));
}

float ashfoxWaterSurfaceAlpha(vec3 transmit, float reflectance, float minAlpha) {
  float opacity = 1.0 - dot(transmit, vec3(0.2126, 0.7152, 0.0722));
  return clamp(opacity + saturate(reflectance) * (1.0 - opacity), minAlpha, 0.98);
}

// Final straight-alpha water colour. With a refracted scene colour (hasSceneColor = 1) the body
// already carries the RGB Beer-Lambert transmission of the displaced background, so the surface
// is written opaque and the transmission is applied exactly once. Without one, the undisplaced
// framebuffer is attenuated by the blend and the body adds only its own in-scatter coverage.
vec3 ashfoxWaterComposite(vec3 body, vec3 reflection, vec3 transmit, float reflectance, float surfaceAlpha, float hasSceneColor) {
  float f = saturate(reflectance);
  if (hasSceneColor > 0.5) {
    return mix(body, reflection, f);
  }
  float bodyOpacity = 1.0 - dot(transmit, vec3(0.2126, 0.7152, 0.0722));
  return (reflection * f + body * bodyOpacity * (1.0 - f)) / max(surfaceAlpha, 0.001);
}

float ashfoxWaterCompositeAlpha(float surfaceAlpha, float hasSceneColor) {
  if (hasSceneColor > 0.5) {
    return 1.0;
  }
  return surfaceAlpha;
}

// Opaque scene composite for a surface written with blending disabled. The shaded surface (its body
// already carries the RGB Beer-Lambert transmission of the refracted bed) covers the coverage share
// of the pixel; the undisplaced scene colour captured after opaques shows through the remainder.
vec3 ashfoxWaterSceneComposite(vec3 surface, vec3 scene, float coverage) {
  return mix(scene, surface, saturate(coverage));
}
