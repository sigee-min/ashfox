// Canonical WebGL2 GLSL ES 3.00 1 m voxel DDA shared across water, SSR, GI and area shadows.
// Brick indirection alpha: 0 = missing brick, 0.5 = loaded empty brick, 1 = occupied brick slot.
precision highp sampler3D;

uniform highp sampler3D uAshfoxRayIndirection3D;
uniform highp sampler3D uAshfoxRayGeom3D;
uniform highp sampler3D uAshfoxRayEmissive3D;
uniform ivec3 uAshfoxRayOriginBrick;
uniform ivec3 uAshfoxRayIndirSize;
uniform ivec3 uAshfoxRayPoolBricks;
uniform float uAshfoxRayReady;
uniform int uAshfoxRayMaxSteps;
uniform float uAshfoxRayMaxReach;
uniform vec3 uAshfoxRaySkyBounce;
uniform vec3 uAshfoxRayGroundBounce;

const float ASHFOX_RAY_EMISSIVE_SCALE = 16.0;

int ashfoxRayBrickLookup(ivec3 brick) {
  ivec3 rel = brick - uAshfoxRayOriginBrick;
  if (
    rel.x < 0 || rel.y < 0 || rel.z < 0 ||
    rel.x >= uAshfoxRayIndirSize.x ||
    rel.y >= uAshfoxRayIndirSize.y ||
    rel.z >= uAshfoxRayIndirSize.z
  ) {
    return -2;
  }
  vec4 e = texelFetch(uAshfoxRayIndirection3D, rel, 0);
  if (e.a < 0.25) return -2;
  if (e.a < 0.75) return -1;
  return int(round(e.r * 255.0)) + int(round(e.g * 255.0)) * 256;
}

ivec3 ashfoxRayPoolTexel(int slot, ivec3 local) {
  int px = slot % max(uAshfoxRayPoolBricks.x, 1);
  int tmp = slot / max(uAshfoxRayPoolBricks.x, 1);
  int py = tmp % max(uAshfoxRayPoolBricks.y, 1);
  int pz = tmp / max(uAshfoxRayPoolBricks.y, 1);
  return ivec3(px * 8 + local.x, py * 8 + local.y, pz * 8 + local.z);
}

// Returns 0 = missing/unresolved/maxSteps, 1 = cleared empty up to maxDist, 2 = solid 1 m hit.
int ashfoxTraceVoxelDda(
  vec3 origin,
  vec3 dir,
  float maxDist,
  float bias,
  out vec3 outAlbedo,
  out vec3 outEmissive,
  out vec3 outNormal,
  out float outDist
) {
  outAlbedo = vec3(0.0);
  outEmissive = vec3(0.0);
  outNormal = vec3(0.0, 1.0, 0.0);
  outDist = 0.0;
  if (uAshfoxRayReady < 0.5 || uAshfoxRayMaxSteps <= 0 || maxDist <= 0.0) return 0;
  float len = length(dir);
  if (len < 1e-6) return 0;
  vec3 d = dir / len;
  vec3 o = origin + d * bias;
  ivec3 startCell = ivec3(floor(origin));
  ivec3 cell = ivec3(floor(o));
  vec3 invD = vec3(
    abs(d.x) > 1e-6 ? 1.0 / d.x : 1e20,
    abs(d.y) > 1e-6 ? 1.0 / d.y : 1e20,
    abs(d.z) > 1e-6 ? 1.0 / d.z : 1e20
  );
  ivec3 stepDir = ivec3(
    d.x > 1e-6 ? 1 : (d.x < -1e-6 ? -1 : 0),
    d.y > 1e-6 ? 1 : (d.y < -1e-6 ? -1 : 0),
    d.z > 1e-6 ? 1 : (d.z < -1e-6 ? -1 : 0)
  );
  vec3 nextBound = vec3(cell) + vec3(
    d.x > 0.0 ? 1.0 : 0.0,
    d.y > 0.0 ? 1.0 : 0.0,
    d.z > 0.0 ? 1.0 : 0.0
  );
  vec3 tMax = vec3(
    stepDir.x != 0 ? (nextBound.x - o.x) * invD.x : 1e20,
    stepDir.y != 0 ? (nextBound.y - o.y) * invD.y : 1e20,
    stepDir.z != 0 ? (nextBound.z - o.z) * invD.z : 1e20
  );
  vec3 tDelta = abs(invD);
  float t = 0.0;
  vec3 hitN = vec3(0.0, 1.0, 0.0);
  bool stepped = false;
  int cachedSlot = -3;
  ivec3 cachedBrick = ivec3(2147483647);

  for (int i = 0; i < 96; i++) {
    if (i >= uAshfoxRayMaxSteps) break;
    if (t > maxDist) {
      outDist = maxDist;
      return 1;
    }
    ivec3 brick = ivec3(floor(vec3(cell) * 0.125));
    if (brick != cachedBrick) {
      cachedBrick = brick;
      cachedSlot = ashfoxRayBrickLookup(brick);
    }
    if (cachedSlot == -2) {
      outDist = t;
      return 0;
    }
    if (cachedSlot == -1) {
      // O(1) brick-level skip across loaded empty 8x8x8 bricks with strict boundary snapping.
      ivec3 bLo = cachedBrick * 8;
      ivec3 bHi = bLo + ivec3(7);
      vec3 bBound = vec3(bLo) + vec3(
        d.x > 0.0 ? 8.0 : 0.0,
        d.y > 0.0 ? 8.0 : 0.0,
        d.z > 0.0 ? 8.0 : 0.0
      );
      vec3 bt = vec3(
        stepDir.x != 0 ? (bBound.x - o.x) * invD.x : 1e20,
        stepDir.y != 0 ? (bBound.y - o.y) * invD.y : 1e20,
        stepDir.z != 0 ? (bBound.z - o.z) * invD.z : 1e20
      );
      float tExit = max(t, min(bt.x, min(bt.y, bt.z)));
      ivec3 exitCell = clamp(ivec3(floor(o + d * tExit)), bLo, bHi);
      if (bt.x <= bt.y && bt.x <= bt.z) {
        hitN = vec3(-float(stepDir.x), 0.0, 0.0);
        exitCell.x = stepDir.x > 0 ? bHi.x + 1 : bLo.x - 1;
      } else if (bt.y <= bt.z) {
        hitN = vec3(0.0, -float(stepDir.y), 0.0);
        exitCell.y = stepDir.y > 0 ? bHi.y + 1 : bLo.y - 1;
      } else {
        hitN = vec3(0.0, 0.0, -float(stepDir.z));
        exitCell.z = stepDir.z > 0 ? bHi.z + 1 : bLo.z - 1;
      }
      t = tExit;
      cell = exitCell;
      stepped = true;
      nextBound = vec3(cell) + vec3(
        d.x > 0.0 ? 1.0 : 0.0,
        d.y > 0.0 ? 1.0 : 0.0,
        d.z > 0.0 ? 1.0 : 0.0
      );
      tMax = vec3(
        stepDir.x != 0 ? (nextBound.x - o.x) * invD.x : 1e20,
        stepDir.y != 0 ? (nextBound.y - o.y) * invD.y : 1e20,
        stepDir.z != 0 ? (nextBound.z - o.z) * invD.z : 1e20
      );
      continue;
    }
    if (cachedSlot >= 0) {
      ivec3 local = cell - brick * 8;
      ivec3 tp = ashfoxRayPoolTexel(cachedSlot, local);
      vec4 geom = texelFetch(uAshfoxRayGeom3D, tp, 0);
      // Skip self-hit when origin sits inside its own quantized solid 1 m cell.
      if (geom.a >= 0.5 && (stepped || cell != startCell)) {
        vec4 em = texelFetch(uAshfoxRayEmissive3D, tp, 0);
        outAlbedo = geom.rgb;
        outEmissive = em.rgb * ASHFOX_RAY_EMISSIVE_SCALE;
        vec3 entryN = cell != startCell ? normalize(vec3(startCell - cell)) : -d;
        outNormal = stepped ? hitN : entryN;
        outDist = t + bias;
        return 2;
      }
    }
    stepped = true;
    if (tMax.x <= tMax.y && tMax.x <= tMax.z) {
      t = tMax.x;
      tMax.x += tDelta.x;
      cell.x += stepDir.x;
      hitN = vec3(-float(stepDir.x), 0.0, 0.0);
    } else if (tMax.y <= tMax.z) {
      t = tMax.y;
      tMax.y += tDelta.y;
      cell.y += stepDir.y;
      hitN = vec3(0.0, -float(stepDir.y), 0.0);
    } else {
      t = tMax.z;
      tMax.z += tDelta.z;
      cell.z += stepDir.z;
      hitN = vec3(0.0, 0.0, -float(stepDir.z));
    }
  }
  outDist = t;
  return 0;
}

vec3 ashfoxShadeVoxelRayHit(
  vec3 albedo,
  vec3 emissive,
  vec3 hitNormal,
  vec3 hitPosition,
  float receiverSky,
  vec3 sunDir,
  vec3 sunColor
) {
  float skyW = clamp(hitNormal.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 amb = mix(uAshfoxRayGroundBounce, uAshfoxRaySkyBounce, skyW) * receiverSky;
  float sLen = length(sunDir);
  vec3 direct = sLen > 1e-4 ? sunColor * max(dot(hitNormal, sunDir / sLen), 0.0) : vec3(0.0);
  // The receiver classifies the fallback, never the sun visibility of the hit.
  // In a sealed cell prove the entire upward path to the last resident layer.
  if (receiverSky < 1.0 && any(greaterThan(direct, vec3(0.0)))) {
    vec3 start = hitPosition + hitNormal * 0.14;
    float reach = uAshfoxRayMaxReach;
    if (receiverSky <= 0.0) {
      float top = float(uAshfoxRayOriginBrick.y + uAshfoxRayIndirSize.y) * 8.0;
      // Stop just inside the half-open grid. Exiting through a side is unresolved.
      reach = sunDir.y > 0.0 ? (top - start.y - 0.001) * sLen / sunDir.y : 0.0;
    }
    vec3 alb, em, n;
    float dist;
    bool clear = reach > 0.0 && reach <= uAshfoxRayMaxReach &&
      ashfoxTraceVoxelDda(start, sunDir, reach, 0.0, alb, em, n, dist) == 1;
    if (!clear) direct = vec3(0.0);
  }
  // Lambertian diffuse BRDF (albedo / PI) keeps hit radiance aligned with Three.js PBR units.
  return albedo * (amb + direct) * 0.31830989 + emissive;
}

float ashfoxRayHash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Samples finite emitter disk footprint for partial visibility and contact-hardening penumbrae.
float ashfoxTraceAreaShadowDda(
  vec3 worldPos,
  vec3 worldNormal,
  vec3 lightPos,
  float extentM,
  int rays,
  float seed
) {
  if (uAshfoxRayReady < 0.5 || rays <= 0) return 1.0;
  vec3 toLight = lightPos - worldPos;
  float dist = length(toLight);
  if (dist < 0.35) return 1.0;
  vec3 dir = toLight / dist;
  if (dot(worldNormal, dir) <= 0.01) return 1.0;
  vec3 up = abs(dir.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 tangent = normalize(cross(up, dir));
  vec3 bitangent = cross(dir, tangent);
  vec3 origin = worldPos + worldNormal * 0.14;
  float rad = max(extentM, 0.05);
  float visible = 0.0;
  float total = 0.0;
  for (int r = 0; r < 6; r++) {
    if (r >= rays) break;
    float ang = (float(r) + ashfoxRayHash12(worldPos.xz + vec2(seed, float(r) * 1.7))) * (6.2831853 / float(rays));
    float rho = sqrt(clamp((float(r) + 0.5) / float(rays), 0.1, 1.0)) * rad;
    vec3 samplePos = lightPos + (tangent * cos(ang) + bitangent * sin(ang)) * rho;
    vec3 rayVec = samplePos - origin;
    float rayLen = length(rayVec);
    float maxDist = max(0.05, rayLen - max(rad * 0.5, 0.55));
    vec3 hAlb;
    vec3 hEm;
    vec3 hN;
    float hD;
    int st = ashfoxTraceVoxelDda(origin, rayVec / max(rayLen, 1e-5), maxDist, 0.05, hAlb, hEm, hN, hD);
    visible += st == 2 ? 0.0 : 1.0;
    total += 1.0;
  }
  return total > 0.0 ? visible / total : 1.0;
}
