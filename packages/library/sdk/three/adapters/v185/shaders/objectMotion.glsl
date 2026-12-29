// Physical per-object, instanced, and skinned motion G-buffer + disocclusion shaders (GLSL ES 3.00).

// @section objectVert
#define attribute in
precision highp sampler2D;
uniform mat4 projectionMatrix;
uniform mat4 viewMatrix;
uniform mat4 modelMatrix;
in vec3 position;
in vec2 uv;
#ifdef USE_INSTANCING
in mat4 instanceMatrix;
#endif
#ifdef USE_SKINNING
in vec4 skinIndex;
in vec4 skinWeight;
#endif

// @section objectFrag
precision highp float;
precision highp int;
precision highp sampler2D;

// @section motionVert
in vec3 normal;
uniform mat4 uPrevModelMatrix;
uniform mat4 uCurrUnjitteredViewProj;
uniform mat4 uPrevViewProj;
uniform float uWindTime;
uniform float uWindPrevTime;
uniform float uWindAmp;
uniform float uWaveAmplitude;
uniform float uWaveTime;
uniform float uWavePrevTime;
uniform float uIsWater;
uniform float uHasPrevInst;
uniform highp sampler2D uPrevInstanceTex;
uniform float uHasSkinPrev;
uniform highp sampler2D uCurrBoneTex;
uniform highp sampler2D uPrevBoneTex;
uniform mat4 uCurrBindMatrix;
uniform mat4 uCurrBindMatrixInv;
uniform mat4 uPrevBindMatrix;
uniform mat4 uPrevBindMatrixInv;

out vec3 vViewPos;
out vec3 vViewNormal;
out vec3 vWorldNormal;
out vec2 vUv;
out vec4 vCurrClip;
out vec4 vPrevClip;

mat4 ashfoxFetchRowMat4(highp sampler2D tex, int row) {
  return mat4(
    texelFetch(tex, ivec2(0, row), 0),
    texelFetch(tex, ivec2(1, row), 0),
    texelFetch(tex, ivec2(2, row), 0),
    texelFetch(tex, ivec2(3, row), 0)
  );
}

vec3 ashfoxMotionDeform(vec3 localPos, vec2 uvCoord, float windTime, float waveTime) {
  vec3 d = vec3(0.0);
  if (uWindAmp > 0.0001) {
    float phase = localPos.x * 0.73 + localPos.z * 0.59 + localPos.y * 0.31;
    float sway = sin(windTime * 1.9 + phase) * 0.65 + sin(windTime * 3.1 + phase * 1.7) * 0.35;
    float weight = clamp(uvCoord.y, 0.0, 1.0);
    d.x += sway * uWindAmp * weight;
    d.z += cos(windTime * 1.5 + phase * 0.9) * uWindAmp * 0.55 * weight;
  }
  if (uIsWater > 0.5 && uWaveAmplitude > 0.0001) {
    float wp = localPos.x * 0.45 + localPos.z * 0.37;
    d.y += sin(waveTime * 1.6 + wp) * uWaveAmplitude;
  }
  return d;
}

#ifdef USE_SKINNING
void ashfoxSkinPose(
  highp sampler2D boneTex,
  mat4 bindMat,
  mat4 bindMatInv,
  vec3 inPos,
  vec3 inNorm,
  out vec3 outPos,
  out vec3 outNorm
) {
  mat4 bx = ashfoxFetchRowMat4(boneTex, int(skinIndex.x + 0.5));
  mat4 by = ashfoxFetchRowMat4(boneTex, int(skinIndex.y + 0.5));
  mat4 bz = ashfoxFetchRowMat4(boneTex, int(skinIndex.z + 0.5));
  mat4 bw = ashfoxFetchRowMat4(boneTex, int(skinIndex.w + 0.5));
  vec4 sv = bindMat * vec4(inPos, 1.0);
  vec4 skinned = bx * sv * skinWeight.x + by * sv * skinWeight.y + bz * sv * skinWeight.z + bw * sv * skinWeight.w;
  outPos = (bindMatInv * skinned).xyz;
  mat4 sm = bx * skinWeight.x + by * skinWeight.y + bz * skinWeight.z + bw * skinWeight.w;
  outNorm = mat3(bindMatInv * sm * bindMat) * inNorm;
}
#endif

void main() {
  vUv = uv;
  vec3 currLocal = position + ashfoxMotionDeform(position, uv, uWindTime, uWaveTime);
  vec3 prevLocal = position + ashfoxMotionDeform(position, uv, uWindPrevTime, uWavePrevTime);
  vec3 localNorm = ashfoxNormal(normal);

  #ifdef ASHFOX_BAT
    currLocal = ashfoxSkinPos(currLocal);
    localNorm = ashfoxSkinNormal(localNorm);
  #elif defined(USE_SKINNING)
    vec3 skinnedCurrPos = currLocal;
    vec3 skinnedCurrNorm = localNorm;
    ashfoxSkinPose(
      uCurrBoneTex,
      uCurrBindMatrix,
      uCurrBindMatrixInv,
      currLocal,
      localNorm,
      skinnedCurrPos,
      skinnedCurrNorm
    );
    currLocal = skinnedCurrPos;
    localNorm = skinnedCurrNorm;
    if (uHasSkinPrev > 0.5) {
      vec3 skinnedPrevPos = prevLocal;
      vec3 unusedNorm = normal;
      ashfoxSkinPose(
        uPrevBoneTex,
        uPrevBindMatrix,
        uPrevBindMatrixInv,
        prevLocal,
        normal,
        skinnedPrevPos,
        unusedNorm
      );
      prevLocal = skinnedPrevPos;
    } else {
      prevLocal = skinnedCurrPos;
    }
  #endif

  vec4 currPos = vec4(currLocal, 1.0);
  vec4 prevPos = vec4(prevLocal, 1.0);

  #ifdef USE_INSTANCING
    currPos = instanceMatrix * currPos;
    localNorm = mat3(instanceMatrix) * localNorm;
    mat4 prevInst = uHasPrevInst > 0.5
      ? ashfoxFetchRowMat4(uPrevInstanceTex, gl_InstanceID)
      : instanceMatrix;
    #ifdef ASHFOX_BAT
      float frame = uHasPrevInst > 0.5 ? prevInst[0].w : aBatFrame;
      prevInst[0].w = 0.0;
      prevPos.xyz = ashfoxSkinPos(prevLocal, frame);
    #endif
    prevPos = prevInst * prevPos;
  #endif

  vec4 currWorld = modelMatrix * currPos;
  vec4 prevWorld = uPrevModelMatrix * prevPos;
  vec4 viewPos = viewMatrix * currWorld;
  vec3 wn = mat3(modelMatrix) * localNorm;
  float wnLen = length(wn);
  vec3 worldNorm = wnLen > 1e-6 ? wn / wnLen : vec3(0.0, 1.0, 0.0);

  vViewPos = viewPos.xyz;
  vWorldNormal = worldNorm;
  vViewNormal = normalize(mat3(viewMatrix) * worldNorm);
  vCurrClip = uCurrUnjitteredViewProj * currWorld;
  vPrevClip = uPrevViewProj * prevWorld;
  gl_Position = projectionMatrix * viewPos;
}

// @section motionFrag
uniform float uRoughness;
uniform float uSurfaceWetness;
uniform float uPuddleCoverage;
uniform float uReflectMask;
uniform float uStaticAo;
uniform float uAlphaTest;
uniform float uFoliage;
uniform float uHasMap;
uniform sampler2D uMap;
uniform float uHasRoughnessMap;
uniform sampler2D uRoughnessMap;
uniform float uHasEmissiveMap;
uniform sampler2D uEmissiveMap;
uniform vec3 uReceiverColor;
uniform float toneMappingExposure;
uniform vec3 uEmissiveColor;
uniform float uEmissiveIntensity;
uniform float uIsTransparent;
uniform float uIsWater;
uniform float uForceReactive;

in vec3 vViewPos;
in vec3 vViewNormal;
in vec3 vWorldNormal;
in vec2 vUv;
in vec4 vCurrClip;
in vec4 vPrevClip;

layout(location = 0) out vec4 outDepthNormal;
layout(location = 1) out vec4 outMaterial;
layout(location = 2) out vec4 outEmissive;
layout(location = 3) out vec4 outVelocity;

void main() {
  if (uAlphaTest > 0.0 && uHasMap > 0.5) {
    if (texture(uMap, vUv).a < uAlphaTest) discard;
  }
  vec3 n = normalize(vViewNormal);
  if (!gl_FrontFacing) n = -n;
  float depthM = max(-vViewPos.z, 0.001);

  float rough = uRoughness;
  if (uHasRoughnessMap > 0.5) {
    rough *= texture(uRoughnessMap, vUv).g;
  }
  float puddle = 0.0;
  float reflectMask = clamp(max(uReflectMask, uIsTransparent), 0.0, 1.0);
  if (uFoliage > 0.5) {
    rough = max(rough, 0.78);
    reflectMask = 0.0;
  } else if (uIsWater > 0.5) {
    reflectMask = 1.0;
  } else if (uSurfaceWetness > 0.001) {
    float up = max(normalize(vWorldNormal).y, 0.0);
    float damp = clamp(uSurfaceWetness * mix(0.45, 1.0, up), 0.0, 1.0);
    rough = clamp(rough * (1.0 - 0.55 * damp), 0.12, 1.0);
    puddle = clamp(uPuddleCoverage * smoothstep(0.85, 0.97, up) * damp * 0.65, 0.0, 1.0);
  }

  vec3 em = uEmissiveColor * uEmissiveIntensity;
  if (uHasEmissiveMap > 0.5) {
    em *= texture(uEmissiveMap, vUv).rgb;
  }
  float emMask = max(em.r, max(em.g, em.b)) > 0.001 ? 1.0 : 0.0;

  float cw = abs(vCurrClip.w) > 1e-6 ? vCurrClip.w : 1.0;
  float pw = abs(vPrevClip.w) > 1e-6 ? vPrevClip.w : 1.0;
  vec2 motionUv = ((vPrevClip.xy / pw) - (vCurrClip.xy / cw)) * 0.5;
  float reactive = uForceReactive;
  if (uFoliage > 0.5) reactive = max(reactive, 0.65);
  else if (uIsTransparent > 0.5 || reflectMask > 0.5 || puddle > 0.35) reactive = max(reactive, 0.6);
  else if (emMask > 0.5) reactive = max(reactive, 0.35);

  outDepthNormal = vec4(n, depthM);
  outMaterial = vec4(clamp(rough, 0.04, 1.0), puddle, reflectMask, uIsWater > 0.5 ? 0.0 : uStaticAo);
  // A receiver never consumes emission as reflectance. Reuse its otherwise empty RGB.
  vec3 receiver = uReceiverColor;
  if (uHasMap > 0.5) receiver *= texture(uMap, vUv).rgb;
  outEmissive = vec4(emMask > 0.5 ? em * toneMappingExposure : receiver, emMask);
  outVelocity = vec4(motionUv, clamp(reactive, 0.0, 1.0), 0.0);
}

// @section idVert
uniform float uWindTime;
uniform float uWindAmp;
uniform float uWaveAmplitude;
uniform float uWaveTime;
uniform float uIsWater;
uniform highp sampler2D uCurrBoneTex;
uniform mat4 uCurrBindMatrix;
uniform mat4 uCurrBindMatrixInv;

out vec2 vUv;
flat out float vInstanceId;
#ifdef ASHFOX_CLUSTER_CUTOUT
flat out float vLayer;
#endif
#ifdef ASHFOX_JOINTS
uniform highp sampler2D uPrevJoints;
flat out float vPoseValid;
#endif

mat4 ashfoxIdFetchBone(highp sampler2D tex, int row) {
  return mat4(
    texelFetch(tex, ivec2(0, row), 0),
    texelFetch(tex, ivec2(1, row), 0),
    texelFetch(tex, ivec2(2, row), 0),
    texelFetch(tex, ivec2(3, row), 0)
  );
}

void main() {
  vUv = uv;
  vec3 localPos = position;
  if (uWindAmp > 0.0001) {
    float phase = position.x * 0.73 + position.z * 0.59 + position.y * 0.31;
    float sway = sin(uWindTime * 1.9 + phase) * 0.65 + sin(uWindTime * 3.1 + phase * 1.7) * 0.35;
    float weight = clamp(uv.y, 0.0, 1.0);
    localPos.x += sway * uWindAmp * weight;
    localPos.z += cos(uWindTime * 1.5 + phase * 0.9) * uWindAmp * 0.55 * weight;
  }
  if (uIsWater > 0.5 && uWaveAmplitude > 0.0001) {
    float wp = position.x * 0.45 + position.z * 0.37;
    localPos.y += sin(uWaveTime * 1.6 + wp) * uWaveAmplitude;
  }
  #ifdef ASHFOX_BAT
    localPos = ashfoxSkinPos(localPos);
  #elif defined(USE_SKINNING)
    mat4 bx = ashfoxIdFetchBone(uCurrBoneTex, int(skinIndex.x + 0.5));
    mat4 by = ashfoxIdFetchBone(uCurrBoneTex, int(skinIndex.y + 0.5));
    mat4 bz = ashfoxIdFetchBone(uCurrBoneTex, int(skinIndex.z + 0.5));
    mat4 bw = ashfoxIdFetchBone(uCurrBoneTex, int(skinIndex.w + 0.5));
    vec4 sv = uCurrBindMatrix * vec4(localPos, 1.0);
    vec4 sk = bx * sv * skinWeight.x + by * sv * skinWeight.y + bz * sv * skinWeight.z + bw * sv * skinWeight.w;
    localPos = (uCurrBindMatrixInv * sk).xyz;
  #endif
  vec4 pos = vec4(localPos, 1.0);
  #ifdef USE_INSTANCING
    pos = instanceMatrix * pos;
    #ifdef ASHFOX_CLUSTER
      // Each pose owns one ID across all its corner runs and visibility lists.
      vInstanceId = float(propRow.z / 4);
      #ifdef ASHFOX_CLUSTER_CUTOUT
        vLayer = float(ashfoxLayer);
      #endif
      #ifdef ASHFOX_JOINTS
        vPoseValid = propRow.w < 0 ? 1.0 : propRead(uPrevJoints, propRow.z + 3).w;
      #endif
    #else
      vInstanceId = float(gl_InstanceID);
    #endif
  #else
    vInstanceId = 0.0;
  #endif
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * pos;
}

// @section idFrag
uniform float uBaseObjectId;
uniform float uValidityAlpha;
uniform float uAlphaTest;
uniform float uHasMap;
uniform sampler2D uMap;

in vec2 vUv;
flat in float vInstanceId;
#ifdef ASHFOX_CLUSTER_CUTOUT
uniform highp sampler2DArray uSurfaceBase;
flat in float vLayer;
#endif
#ifdef ASHFOX_JOINTS
flat in float vPoseValid;
#endif
out vec4 outId;

void main() {
  if (uAlphaTest > 0.0 && uHasMap > 0.5) {
    if (texture(uMap, vUv).a < uAlphaTest) discard;
  }
  #ifdef ASHFOX_CLUSTER_CUTOUT
    if (texture(uSurfaceBase, vec3(vUv, vLayer)).a < uAlphaTest) discard;
  #endif
  float rawId = mod(uBaseObjectId + vInstanceId, 16777215.0);
  float r = mod(rawId, 256.0);
  float g = mod(floor(rawId / 256.0), 256.0);
  float b = floor(rawId / 65536.0);
  outId = vec4(r / 255.0, g / 255.0, b / 255.0, uValidityAlpha);
  #ifdef ASHFOX_JOINTS
    if (vPoseValid == 0.0) outId.a = 0.5;
  #endif
}

// @section quadVert
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}

// @section motionResolveFrag
uniform highp sampler2D uCurrDepthNormalTex;
uniform highp sampler2D uCurrVelocityTex;
uniform highp sampler2D uCurrObjectIdTex;
uniform highp sampler2D uPrevDepthNormalTex;
uniform highp sampler2D uPrevObjectIdTex;
uniform vec2 uTexelSize;
uniform float uResetMotion;

in vec2 vUv;
out vec4 outVelocity;

bool idDiffers(vec3 a, vec3 b) {
  return any(greaterThan(abs(a - b), vec3(0.5 / 255.0)));
}

void main() {
  vec4 currDn = texture(uCurrDepthNormalTex, vUv);
  vec4 currVel = texture(uCurrVelocityTex, vUv);
  vec4 currId = texture(uCurrObjectIdTex, vUv);
  float currDepth = currDn.a;
  vec2 vel = currVel.xy;
  float reactive = currVel.b;

  if (uResetMotion > 0.5 || (currDepth > 0.0 && currId.a < 0.75)) {
    reactive = 1.0;
    outVelocity = vec4(vel, reactive, currVel.a);
    return;
  }

  vec2 prevUv = vUv + vel;
  bool oob = prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0;
  if (oob) {
    outVelocity = vec4(vel, currDepth > 0.0 ? 1.0 : reactive, currVel.a);
    return;
  }

  vec4 prevDn = texture(uPrevDepthNormalTex, prevUv);
  vec4 prevId = texture(uPrevObjectIdTex, prevUv);
  float prevDepth = prevDn.a;
  bool reject = false;

  if ((prevDepth <= 0.0) != (currDepth <= 0.0)) {
    reject = true;
  } else if (currDepth > 0.0 && idDiffers(currId.rgb, prevId.rgb)) {
    reject = true;
  } else if (currDepth > 0.0 && prevDepth > 0.0) {
    float relDepth = abs(prevDepth - currDepth) / max(currDepth, 0.25);
    if (relDepth > 0.06) {
      reject = true;
    } else {
      float nLenC = length(currDn.rgb);
      float nLenP = length(prevDn.rgb);
      if (nLenC > 1e-4 && nLenP > 1e-4 && dot(currDn.rgb / nLenC, prevDn.rgb / nLenP) < 0.75) {
        reject = true;
      }
    }
  }

  // Kill thin ghost fringes on disoccluded silhouettes behind moving objects.
  if (!reject && length(vel) > 0.0005) {
    vec2 ox = vec2(uTexelSize.x, 0.0);
    vec2 oy = vec2(0.0, uTexelSize.y);
    if (
      idDiffers(currId.rgb, texture(uPrevObjectIdTex, clamp(prevUv + ox, vec2(0.0), vec2(1.0))).rgb) ||
      idDiffers(currId.rgb, texture(uPrevObjectIdTex, clamp(prevUv - ox, vec2(0.0), vec2(1.0))).rgb) ||
      idDiffers(currId.rgb, texture(uPrevObjectIdTex, clamp(prevUv + oy, vec2(0.0), vec2(1.0))).rgb) ||
      idDiffers(currId.rgb, texture(uPrevObjectIdTex, clamp(prevUv - oy, vec2(0.0), vec2(1.0))).rgb)
    ) {
      reactive = max(reactive, 0.85);
    }
  }

  outVelocity = vec4(vel, reject ? 1.0 : reactive, currVel.a);
}
