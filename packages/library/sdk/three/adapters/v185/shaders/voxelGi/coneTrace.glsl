// @section fullscreenVert
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}

// @section mipReduceFrag
precision highp float;
precision highp sampler3D;
uniform sampler3D uSrcVol;
uniform ivec3 uSrcSize;
uniform int uSliceZ;
uniform float uMaxStored;
out vec4 outColor;

vec3 clampFiniteRad(vec3 rad) {
  float r = (rad.r >= 0.0 && rad.r <= uMaxStored) ? rad.r : (rad.r > uMaxStored ? uMaxStored : 0.0);
  float g = (rad.g >= 0.0 && rad.g <= uMaxStored) ? rad.g : (rad.g > uMaxStored ? uMaxStored : 0.0);
  float b = (rad.b >= 0.0 && rad.b <= uMaxStored) ? rad.b : (rad.b > uMaxStored ? uMaxStored : 0.0);
  return vec3(r, g, b);
}

vec4 fetchSrc(ivec3 p) {
  ivec3 c = clamp(p, ivec3(0), uSrcSize - ivec3(1));
  return texelFetch(uSrcVol, c, 0);
}

void main() {
  ivec3 dst = ivec3(int(gl_FragCoord.x), int(gl_FragCoord.y), uSliceZ);
  ivec3 b = dst * 2;
  vec4 c0 = fetchSrc(b + ivec3(0, 0, 0));
  vec4 c1 = fetchSrc(b + ivec3(1, 0, 0));
  vec4 c2 = fetchSrc(b + ivec3(0, 1, 0));
  vec4 c3 = fetchSrc(b + ivec3(1, 1, 0));
  vec4 c4 = fetchSrc(b + ivec3(0, 0, 1));
  vec4 c5 = fetchSrc(b + ivec3(1, 0, 1));
  vec4 c6 = fetchSrc(b + ivec3(0, 1, 1));
  vec4 c7 = fetchSrc(b + ivec3(1, 1, 1));
  vec3 sumRad = c0.rgb + c1.rgb + c2.rgb + c3.rgb + c4.rgb + c5.rgb + c6.rgb + c7.rgb;
  float sumAlpha = c0.a + c1.a + c2.a + c3.a + c4.a + c5.a + c6.a + c7.a;
  // Conservative opacity prevents 1-voxel walls from vanishing at coarser mips.
  float outAlpha = clamp(sumAlpha * 0.25, 0.0, 1.0);
  outColor = vec4(clampFiniteRad(sumRad * 0.125), outAlpha);
}

// @section bounceTraceFrag
precision highp float;
precision highp sampler3D;
uniform sampler3D uAlbedoOpacity3D;
uniform sampler3D uBaseRadiance3D;
uniform sampler3D uMip0;
uniform sampler3D uMip1;
uniform sampler3D uMip2;
uniform sampler3D uMip3;
uniform sampler3D uMip4;
uniform ivec3 uVolSize;
uniform int uSliceZ;
uniform int uConeSteps;
uniform float uBounceReflect;
uniform float uMaxRadiance;
uniform float uRadianceEncode;
uniform float uRadianceDecode;
uniform float uEnableBounce;
out vec4 outColor;

vec3 clampFiniteRad(vec3 rad) {
  float r = (rad.r >= 0.0 && rad.r <= uMaxRadiance) ? rad.r : (rad.r > uMaxRadiance ? uMaxRadiance : 0.0);
  float g = (rad.g >= 0.0 && rad.g <= uMaxRadiance) ? rad.g : (rad.g > uMaxRadiance ? uMaxRadiance : 0.0);
  float b = (rad.b >= 0.0 && rad.b <= uMaxRadiance) ? rad.b : (rad.b > uMaxRadiance ? uMaxRadiance : 0.0);
  return vec3(r, g, b);
}

vec4 sampleMip(vec3 uvw, float lod) {
  if (lod < 0.5) return texture(uMip0, uvw);
  if (lod < 1.5) return mix(texture(uMip0, uvw), texture(uMip1, uvw), lod - 0.5);
  if (lod < 2.5) return mix(texture(uMip1, uvw), texture(uMip2, uvw), lod - 1.5);
  if (lod < 3.5) return mix(texture(uMip2, uvw), texture(uMip3, uvw), lod - 2.5);
  return mix(texture(uMip3, uvw), texture(uMip4, uvw), clamp(lod - 3.5, 0.0, 1.0));
}

vec4 traceCone(vec3 originVoxel, vec3 dir, float aperture) {
  vec3 volF = vec3(uVolSize);
  vec3 accum = vec3(0.0);
  float geomT = 1.0;
  float airT = 1.0;
  float t = 0.75;
  for (int i = 0; i < 16; i++) {
    if (i >= uConeSteps || geomT <= 0.008) break;
    vec3 p = originVoxel + dir * t;
    if (p.x < 0.0 || p.y < 0.0 || p.z < 0.0 || p.x >= volF.x || p.y >= volF.y || p.z >= volF.z) {
      break;
    }
    // Exact voxel-resolution sampling near origin prevents thin 1-voxel wall leakage.
    float diam = max(1.0, aperture * t);
    float lod = t < 2.25 ? 0.0 : clamp(log2(diam), 0.0, 4.0);
    vec4 s = t < 2.25 ? texelFetch(uMip0, ivec3(floor(p)), 0) : sampleMip(p / volF, lod);
    vec3 rad = clampFiniteRad(s.rgb * uRadianceDecode);
    float a = clamp(s.a, 0.0, 1.0);
    if (a > 0.01) {
      accum += geomT * rad * a;
      geomT *= (1.0 - a);
    } else if (rad.r + rad.g + rad.b > 0.0001) {
      // Air-stored bounce/emitter radiance decays with distance so coarse cells never flood the scene.
      float emA = clamp(0.45 * min(diam, 2.0), 0.12, 0.65);
      float distAtten = 1.0 / (1.0 + 0.25 * t * t);
      accum += geomT * airT * rad * emA * distAtten;
      airT *= (1.0 - emA);
    }
    t += max(0.75, 0.55 * diam);
  }
  return vec4(clampFiniteRad(accum), 1.0 - geomT);
}

vec4 fetchGeom(ivec3 p) {
  if (p.x < 0 || p.y < 0 || p.z < 0 || p.x >= uVolSize.x || p.y >= uVolSize.y || p.z >= uVolSize.z) {
    return vec4(0.0);
  }
  return texelFetch(uAlbedoOpacity3D, p, 0);
}

vec3 estimateBounceAlbedo(ivec3 p, out bool hasSurface, out vec3 outNormal) {
  vec3 albSum = vec3(0.0);
  vec3 nSum = vec3(0.0);
  float count = 0.0;
  ivec3 dirs[6];
  dirs[0] = ivec3(1, 0, 0);
  dirs[1] = ivec3(-1, 0, 0);
  dirs[2] = ivec3(0, 1, 0);
  dirs[3] = ivec3(0, -1, 0);
  dirs[4] = ivec3(0, 0, 1);
  dirs[5] = ivec3(0, 0, -1);
  for (int i = 0; i < 6; i++) {
    vec4 g = fetchGeom(p + dirs[i]);
    if (g.a >= 0.4) {
      albSum += g.rgb;
      nSum -= vec3(dirs[i]);
      count += 1.0;
    }
  }
  if (count > 0.5) {
    hasSurface = true;
    float nLen = length(nSum);
    outNormal = nLen > 0.001 ? nSum / nLen : vec3(0.0, 1.0, 0.0);
    return clamp(albSum / count, vec3(0.04), vec3(0.85));
  }
  hasSurface = false;
  outNormal = vec3(0.0, 1.0, 0.0);
  return vec3(0.0);
}

void main() {
  ivec3 p = ivec3(int(gl_FragCoord.x), int(gl_FragCoord.y), uSliceZ);
  vec4 geom = texelFetch(uAlbedoOpacity3D, p, 0);
  vec4 base = texelFetch(uBaseRadiance3D, p, 0);
  vec3 baseRad = clampFiniteRad(base.rgb * uRadianceDecode);
  // Opaque solid voxels block cones strictly and never store front-face bounce on the shared cell.
  if (geom.a >= 0.99) {
    outColor = vec4(baseRad * uRadianceEncode, geom.a);
    return;
  }
  if (uEnableBounce < 0.5) {
    outColor = vec4(baseRad * uRadianceEncode, geom.a);
    return;
  }
  bool hasSurface = false;
  vec3 surfN = vec3(0.0, 1.0, 0.0);
  vec3 bounceAlb = estimateBounceAlbedo(p, hasSurface, surfN);
  // Only air cells adjacent to opaque/semi-opaque geometry scatter bounced diffuse radiance.
  if (!hasSurface) {
    outColor = vec4(baseRad * uRadianceEncode, geom.a);
    return;
  }
  vec3 origin = vec3(p) + vec3(0.5);
  vec3 cDirs[6];
  cDirs[0] = vec3(1.0, 0.0, 0.0);
  cDirs[1] = vec3(-1.0, 0.0, 0.0);
  cDirs[2] = vec3(0.0, 1.0, 0.0);
  cDirs[3] = vec3(0.0, -1.0, 0.0);
  cDirs[4] = vec3(0.0, 0.0, 1.0);
  cDirs[5] = vec3(0.0, 0.0, -1.0);
  vec3 irr = vec3(0.0);
  float wSum = 0.0;
  for (int i = 0; i < 6; i++) {
    vec3 cd = cDirs[i];
    if (fetchGeom(p + ivec3(cd)).a >= 0.99) continue;
    float hemi = max(0.0, dot(cd, surfN));
    if (hemi <= 0.0001) continue;
    irr += traceCone(origin, cd, 0.65).rgb * hemi;
    wSum += hemi;
  }
  vec3 bounced = wSum > 0.0 ? (irr / wSum) * bounceAlb * uBounceReflect : vec3(0.0);
  outColor = vec4(clampFiniteRad(baseRad + bounced) * uRadianceEncode, geom.a);
}

// @section packAtlasFrag
precision highp float;
precision highp sampler3D;
uniform sampler3D uAlbedoOpacity3D;
uniform sampler3D uMip0;
uniform sampler3D uMip1;
uniform sampler3D uMip2;
uniform sampler3D uMip3;
uniform sampler3D uMip4;
uniform sampler2D uSlotMapTex;
uniform ivec3 uVolSize;
uniform ivec3 uOriginBrick;
uniform float uBrickCore;
uniform float uBrickHalo;
uniform float uBrickStride;
uniform float uAtlasCols;
uniform int uConeSteps;
uniform float uMaxRadiance;
uniform float uRadianceEncode;
uniform float uRadianceDecode;
uniform float uEnableGather;
out vec4 outColor;

vec3 clampFiniteRad(vec3 rad) {
  float r = (rad.r >= 0.0 && rad.r <= uMaxRadiance) ? rad.r : (rad.r > uMaxRadiance ? uMaxRadiance : 0.0);
  float g = (rad.g >= 0.0 && rad.g <= uMaxRadiance) ? rad.g : (rad.g > uMaxRadiance ? uMaxRadiance : 0.0);
  float b = (rad.b >= 0.0 && rad.b <= uMaxRadiance) ? rad.b : (rad.b > uMaxRadiance ? uMaxRadiance : 0.0);
  return vec3(r, g, b);
}

vec4 sampleMip(vec3 uvw, float lod) {
  if (lod < 0.5) return texture(uMip0, uvw);
  if (lod < 1.5) return mix(texture(uMip0, uvw), texture(uMip1, uvw), lod - 0.5);
  if (lod < 2.5) return mix(texture(uMip1, uvw), texture(uMip2, uvw), lod - 1.5);
  if (lod < 3.5) return mix(texture(uMip2, uvw), texture(uMip3, uvw), lod - 2.5);
  return mix(texture(uMip3, uvw), texture(uMip4, uvw), clamp(lod - 3.5, 0.0, 1.0));
}

vec3 gatherCone(vec3 originVoxel, vec3 dir, float aperture) {
  vec3 volF = vec3(uVolSize);
  vec3 accum = vec3(0.0);
  float geomT = 1.0;
  float airT = 1.0;
  float t = 0.65;
  for (int i = 0; i < 16; i++) {
    if (i >= uConeSteps || geomT <= 0.008) break;
    vec3 p = originVoxel + dir * t;
    if (p.x < 0.0 || p.y < 0.0 || p.z < 0.0 || p.x >= volF.x || p.y >= volF.y || p.z >= volF.z) {
      break;
    }
    float diam = max(1.0, aperture * t);
    float lod = t < 2.25 ? 0.0 : clamp(log2(diam), 0.0, 4.0);
    vec4 s = t < 2.25 ? texelFetch(uMip0, ivec3(floor(p)), 0) : sampleMip(p / volF, lod);
    vec3 rad = clampFiniteRad(s.rgb * uRadianceDecode);
    float a = clamp(s.a, 0.0, 1.0);
    if (a > 0.01) {
      accum += geomT * rad * a;
      geomT *= (1.0 - a);
    } else if (rad.r + rad.g + rad.b > 0.0001) {
      float emA = clamp(0.45 * min(diam, 2.0), 0.12, 0.65);
      float distAtten = 1.0 / (1.0 + 0.25 * t * t);
      accum += geomT * airT * rad * emA * distAtten;
      airT *= (1.0 - emA);
    }
    t += max(0.75, 0.55 * diam);
  }
  return clampFiniteRad(accum);
}

void main() {
  vec2 tc = floor(gl_FragCoord.xy);
  float sliceW = uBrickStride * uBrickStride;
  float colIdx = floor(tc.x / sliceW);
  float rowIdx = floor(tc.y / uBrickStride);
  float slot = rowIdx * uAtlasCols + colIdx;
  vec4 slotMeta = texelFetch(uSlotMapTex, ivec2(int(slot), 0), 0);
  if (slotMeta.a < 0.25) {
    outColor = vec4(0.0);
    return;
  }
  float lx = tc.x - colIdx * sliceW;
  float py = floor(lx / uBrickStride);
  float px = lx - py * uBrickStride;
  float pz = tc.y - rowIdx * uBrickStride;
  ivec3 brickCoord = ivec3(round(slotMeta.xyz));
  ivec3 volP = (brickCoord - uOriginBrick) * int(uBrickCore) + ivec3(int(px), int(py), int(pz)) - ivec3(int(uBrickHalo));
  if (volP.x < 0 || volP.y < 0 || volP.z < 0 || volP.x >= uVolSize.x || volP.y >= uVolSize.y || volP.z >= uVolSize.z) {
    outColor = vec4(0.0);
    return;
  }
  vec4 geom = texelFetch(uAlbedoOpacity3D, volP, 0);
  float pass = clamp(1.0 - geom.a, 0.0, 1.0);
  vec4 selfRad = texelFetch(uMip0, volP, 0);
  if (geom.a >= 0.99) {
    // Solid cells write zero pass so trilinear halo sampling never bleeds across walls.
    outColor = vec4(0.0);
    return;
  }
  if (slotMeta.a < 0.75) {
    // Static bounce already baked: keep opacity-aware pass-through alpha, mask GI RGB to zero.
    outColor = vec4(0.0, 0.0, 0.0, pass);
    return;
  }
  vec3 direct = clampFiniteRad(selfRad.rgb * uRadianceDecode);
  if (uEnableGather < 0.5) {
    outColor = vec4(direct * uRadianceEncode, pass);
    return;
  }
  vec3 origin = vec3(volP) + vec3(0.5);
  vec3 cDirs[6];
  cDirs[0] = vec3(1.0, 0.0, 0.0);
  cDirs[1] = vec3(-1.0, 0.0, 0.0);
  cDirs[2] = vec3(0.0, 1.0, 0.0);
  cDirs[3] = vec3(0.0, -1.0, 0.0);
  cDirs[4] = vec3(0.0, 0.0, 1.0);
  cDirs[5] = vec3(0.0, 0.0, -1.0);
  vec3 gather = vec3(0.0);
  float wSum = 0.0;
  for (int i = 0; i < 6; i++) {
    ivec3 np = volP + ivec3(cDirs[i]);
    bool blocked = np.x >= 0 && np.y >= 0 && np.z >= 0 && np.x < uVolSize.x && np.y < uVolSize.y && np.z < uVolSize.z && texelFetch(uAlbedoOpacity3D, np, 0).a >= 0.99;
    if (blocked) continue;
    gather += gatherCone(origin, cDirs[i], 0.65);
    wSum += 1.0;
  }
  vec3 irr = clampFiniteRad(max(direct, wSum > 0.0 ? gather / wSum : vec3(0.0)));
  outColor = vec4(irr * uRadianceEncode, pass);
}
