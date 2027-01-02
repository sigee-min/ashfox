// @section noise
#ifndef ASHFOX_SHARED_NOISE
#define ASHFOX_SHARED_NOISE
// @ashfox:generated-start noise
// @ashfox:generated-end noise
#endif

// @section surface_pars
#ifndef ASHFOX_SHARED_SURFACE
#define ASHFOX_SHARED_SURFACE
// @ashfox:generated-start surface
// @ashfox:generated-end surface
// @ashfox:generated-start terrainCrevice
// @ashfox:generated-end terrainCrevice
// @ashfox:generated-start terrainPom
// @ashfox:generated-end terrainPom
#endif

// @section vert_pars
#ifdef ASHFOX_CELL_LIGHT
attribute float ashfoxCellLight;
flat out float vAshfoxCellBlock;
#endif
#if defined(ASHFOX_HAS_SKY_ACCESS) || defined(ASHFOX_HAS_SKY_EXPOSURE)
attribute vec4 _sky_edge;
#endif
#ifdef ASHFOX_SCATTER_SKY_EXPOSURE
#ifndef USE_UV1
attribute vec2 uv1;
#endif
#endif
#ifdef ASHFOX_HAS_INST_WET_EXPOSURE
attribute float aAshfoxWetExposure;
#endif
#ifdef ASHFOX_DYNAMIC_WET_EXPOSURE
uniform float uAshfoxEntitySkyExposure;
#endif
varying float vAshfoxSkyAccess;
varying float vAshfoxSkyExposure;
varying vec3 vAshfoxWetPos;
varying vec3 vAshfoxWetNorm;

// @section fog
uniform vec3 uAerialHorizonBase;
uniform vec3 uAerialHorizonRayleigh;
uniform vec3 uAerialHorizonMie;
uniform vec3 uAerialUpperRayleigh;
uniform vec3 uAerialSunDir;
uniform float uAerialFogDensity;
uniform float uAerialHeightFalloff;
uniform float uAerialClearAirM;
uniform float uAerialRefY;
uniform float uAerialMistAltitude;
uniform float uAerialMistDensity;
uniform float uCameraSubterraneanFactor;


// @ashfox:generated-start aerial
// @ashfox:generated-end aerial
vec4 worldFog(vec3 worldPos, float access) {
  return ashfoxEvalNativeAerial(uAerialClearAirM, cameraPosition, worldPos, uAerialRefY, uAerialFogDensity, uAerialHeightFalloff, vec2(uAerialMistAltitude, uAerialMistDensity), uAerialHorizonBase, uAerialHorizonRayleigh, uAerialHorizonMie, uAerialUpperRayleigh, uAerialSunDir, access, uCameraSubterraneanFactor);
}

// @section vert_body
#include <worldpos_vertex>
// Pulled terrain carries committed sky in its corners even on array materials.
#ifdef ASHFOX_CELL_LIGHT
vAshfoxSkyAccess = mod(ashfoxCellLight, 256.0) / 255.0;
vAshfoxCellBlock = floor(ashfoxCellLight / 256.0) / 15.0;
#elif defined(ASHFOX_VOXEL_CORNERS) || (defined(ASHFOX_HAS_SKY_ACCESS) && !defined(ASHFOX_ARCHETYPE_ARRAY) && !defined(ASHFOX_ATLAS_COUNT))
vAshfoxSkyAccess = clamp(_sky_edge.x, 0.0, 1.0);
#else
vAshfoxSkyAccess = 1.0;
#endif
#ifdef ASHFOX_HAS_SKY_EXPOSURE
vAshfoxSkyExposure = clamp(_sky_edge.y, 0.0, 1.0);
#elif defined(ASHFOX_SCATTER_SKY_EXPOSURE)
vAshfoxSkyExposure = clamp(uv1.x, 0.0, 1.0);
#elif defined(ASHFOX_HAS_INST_WET_EXPOSURE)
vAshfoxSkyExposure = clamp(aAshfoxWetExposure, 0.0, 1.0);
#elif defined(ASHFOX_DYNAMIC_WET_EXPOSURE)
vAshfoxSkyExposure = clamp(uAshfoxEntitySkyExposure, 0.0, 1.0);
#else
vAshfoxSkyExposure = 1.0;
#endif
vec4 aerialWp = vec4(transformed, 1.0);
vec3 ashfoxWetObjN = objectNormal;
#ifdef USE_BATCHING
aerialWp = batchingMatrix * aerialWp;
#endif
#ifdef USE_INSTANCING
aerialWp = instanceMatrix * aerialWp;
ashfoxWetObjN = mat3(instanceMatrix) * ashfoxWetObjN;
#endif
aerialWp = modelMatrix * aerialWp;
vAshfoxWetPos = aerialWp.xyz;
vAshfoxWetNorm = normalize(mat3(modelMatrix) * ashfoxWetObjN);


// @section room_lookup
uniform highp sampler2D uAshfoxRooms;
uniform float uAshfoxRoomCell;

vec4 ashfoxRoomData(int at) {
  return texelFetch(uAshfoxRooms, ivec2(at & 255, at >> 8), 0);
}

int ashfoxReceiverRoom(vec3 p, vec3 normal, out float roomWeight) {
  roomWeight = 1.0;
  if (uAshfoxRoomCell == 0.0) return 0;
  ivec2 cell = ivec2(floor(p.xz / uAshfoxRoomCell));
  int reveal = 0;
  vec4 header = ashfoxRoomData((cell.x + 31 * cell.y) & 255);
  if (p.y < header.z || p.y > header.w) return 0;
  ivec2 range = ivec2(header.xy);
  for (int i = range.x; i < range.y; ++i) {
    vec4 entry = ashfoxRoomData(i);
    if (p.y < entry.z || p.y > entry.w) continue;
    ivec2 room = ivec2(entry.xy);
    vec4 first = ashfoxRoomData(room.x);
    vec3 lo = first.xyz;
    vec4 hi = ashfoxRoomData(room.x + 1);
    bool column = all(greaterThanEqual(p.xz,lo.xz)) && all(lessThanEqual(p.xz,hi.xz));
    if (column && p.y >= lo.y && p.y <= hi.y) {
      roomWeight = 1.0;
      return room.x;
    }
    vec4 bounds = ashfoxRoomData(room.x+3);
    if (any(lessThan(p.xz,bounds.xy)) || any(greaterThan(p.xz,bounds.zw))) continue;
    // The adjoining throat already has disjoint panes with blockers removed.
    // Axial faces choose a floor by normal, side walls split at mid-slab.
    for (int j = room.x + 4; j < int(first.w); j += 4) {
      vec4 a = ashfoxRoomData(j);
      vec3 b = ashfoxRoomData(j+1).xyz;
      if (any(lessThan(p,a.xyz)) || any(greaterThanEqual(p,b))) continue;
      vec3 mid = (a.xyz+b)*0.5;
      vec3 axis = ashfoxRoomData(j+2).xyz;
      if (a.w <= 0.0) {
        float facing = dot(axis,normal);
        if (facing < -0.001 || (facing <= 0.001 && dot(mid-p,normal) > 0.0)) {
          // Inward trim can sit beyond the pane. Its depth, like that of
          // the jamb, sets the share of room light up to the split.
          float depth = dot(b-a.xyz,abs(axis));
          float span = -a.w * depth;
          float travel = dot(p-mix(a.xyz,b,lessThan(axis,vec3(0.0))),axis);
          if (travel < span) {
            roomWeight = 1.0 - travel/span;
            reveal = room.x;
          }
        }
        continue;
      }
      if (axis.y >= 0.0 || !column) continue;
      bool side = abs(normal.y) < 0.001;
      if (side && dot(mid-p,normal) <= 0.0) continue;
      int floorRoom = (side ? p.y >= mid.y : normal.y > 0.0) ? room.x : int(a.w);
      if (all(greaterThanEqual(p.xz,ashfoxRoomData(floorRoom).xz)) &&
          all(lessThan(p.xz,ashfoxRoomData(floorRoom+1).xz))) reveal = floorRoom;
    }
    if (!column || normal.y < -0.001) continue;
    // Only the empty slices facing into the loft are receivers.
    for (int j = 0; j < room.y; ++j) {
      int k = int(hi.w) + 2*j;
      vec3 a = ashfoxRoomData(k).xyz, b = ashfoxRoomData(k+1).xyz;
      if (all(greaterThanEqual(p,a)) && all(lessThan(p,b)) &&
          dot((a+b)*0.5-p,normal) > 0.0) reveal = room.x;
    }
  }
  return reveal;
}

uniform mat4 uViewToRoom;
float ashfoxViewRoomWeight(vec3 position, vec3 normal) {
  if (uAshfoxRoomCell == 0.0) return 0.0;
  vec3 p = (uViewToRoom * vec4(position,1.0)).xyz;
  vec3 n = normalize(mat3(uViewToRoom) * normal);
  float weight;
  int room = ashfoxReceiverRoom(p + n * (uAshfoxRoomCell * 0.00025), n, weight);
  return room == 0 ? 0.0 : weight;
}

// @section frag_pars
#ifdef ASHFOX_CELL_LIGHT
flat in float vAshfoxCellBlock;
#endif
varying float vAshfoxSkyAccess;
varying float vAshfoxSkyExposure;
varying vec3 vAshfoxWetPos;
varying vec3 vAshfoxWetNorm;
uniform bool uAshfoxOpenAir;
uniform vec4 uAshfoxLampHazeParams;
#define ASHFOX_ROOM_LIGHT
uniform mat4 uAshfoxLampFrame;
uniform float uAshfoxRoomTime;
uniform vec3 uAshfoxRoomSky;
uniform vec3 uAshfoxRoomAlbedo;
// Isotropic flux is 4πI. Only the room returns after the first pass are
// indirect, and BRDF_Lambert converts incident irradiance to radiance.
vec3 ashfoxRoomBounce(vec3 incident, float d2, vec2 room) {
  return incident * (4.0*PI*d2*(room.y-1.0) / (room.x + 4.0*PI*d2));
}

vec2 ashfoxRoomHit(vec3 p, vec3 d, vec3 lo, vec3 hi) {
  vec3 inv = 1.0 / mix(d, vec3(1e-7), lessThan(abs(d), vec3(1e-7)));
  vec3 a = (lo - p) * inv, b = (hi - p) * inv;
  vec3 nearT = min(a,b), farT = max(a,b);
  return vec2(max(max(nearT.x, nearT.y), nearT.z), min(min(farT.x, farT.y), farT.z));
}

// A partition isolates the source completely. A tread shadows only direct light.
const int ASHFOX_PARTITION = 2;
int ashfoxRoomShadow(int at, vec3 p, vec3 d, bool direct, float stopAt) {
  int start = int(ashfoxRoomData(at).w);
  int end = int(ashfoxRoomData(at + 1).w);
  int shade = ASHFOX_PARTITION;
  for (int i = start; i < end; i += 2) {
    vec4 lo = ashfoxRoomData(i);
    vec3 hi = ashfoxRoomData(i+1).xyz;
    // The last subtree contains every tread. Only direct rays need it.
    if (lo.w < 0.0) {
      if (!direct || min(p.y,p.y+d.y) >= hi.y) break;
      shade = 1;
    }
    vec2 hit = ashfoxRoomHit(p,d,lo.xyz,hi);
    if (max(hit.x,0.0) < min(hit.y,shade == ASHFOX_PARTITION ? stopAt : 1.0)) {
      if (lo.w == 0.0) return shade;
    } else {
      i += int(abs(lo.w));
    }
  }
  return 0;
}

int ashfoxRoomShadow(int at, vec3 p, vec3 d, bool direct) {
  return ashfoxRoomShadow(at,p,d,direct,1.0);
}

int ashfoxFixtureShadow(int at, vec3 p, vec3 d, bool direct, vec4 cell) {
  float stopAt = 1.0;
  if (cell.w > 0.0 && all(lessThanEqual(abs(p+d-cell.xyz),vec3(cell.w)))) {
    stopAt = ashfoxRoomHit(p,d,cell.xyz-cell.w,cell.xyz+cell.w).x;
  }
  return ashfoxRoomShadow(at,p,d,direct,stopAt);
}

// Both faces of the frame must clear the ray. Follow a shared wall or stair
// through its recorded peer before accepting an exterior light.
float ashfoxRoomRay(int at, vec3 p, vec3 d) {
  for (int hop = 0; hop < 4; ++hop) {
    if (ashfoxRoomShadow(at,p,d,true) != 0) return 0.0;
    int end = int(ashfoxRoomData(at).w);
    int nextRoom = -1;
    for (int i = at + 4; i < end; i += 4) {
      vec4 n = ashfoxRoomData(i+2);
      float cosine = dot(n.xyz,d);
      if (cosine <= 0.0) continue;
      vec4 lo = ashfoxRoomData(i), hi = ashfoxRoomData(i+1);
      vec2 hit = ashfoxRoomHit(p,d,lo.xyz,hi.xyz);
      // A receiver on the reveal has already crossed the inner mouth.
      float depth = dot(abs(n.xyz),hi.xyz-lo.xyz);
      float near = min(dot(lo.xyz-p,n.xyz),dot(hi.xyz-p,n.xyz));
      if (hit.y > 1.0 || hit.y <= 0.0 || max(hit.x,0.0)*cosine > max(near,0.0)+1e-4 ||
          hit.y*cosine + 1e-4 < near + depth) continue;
      if (lo.w <= 0.0) return hi.w;
      nextRoom = int(lo.w);
      break;
    }
    if (nextRoom < 0) break;
    at = nextRoom;
  }
  return 0.0;
}

// Projected solid angle of each clear rectangle. Skylight strikes the
// receiver directly and returns diffusely from opposing walls and ground.
vec3 ashfoxRoomSky(int at, vec3 p, vec3 normal, float inverseArea, out float skyAccess) {
  skyAccess = 0.0;
  vec3 flux = vec3(0.0);
  int end = int(ashfoxRoomData(at).w);
  for (int i = at + 4; i < end; i += 4) {
    vec4 lo = ashfoxRoomData(i), hi = ashfoxRoomData(i+1), n = ashfoxRoomData(i+2);
    vec3 d = (lo.xyz + hi.xyz)*0.5 - p;
    if (lo.w <= 0.0) d += n.xyz * (hi.xyz-lo.xyz) * (-lo.w-0.5);
    float r2 = max(dot(d,d), 1e-6);
    vec3 l = d * inversesqrt(r2);
    float projected = n.w * max(dot(n.xyz,l), 0.0);
    float cosine = dot(normal,l);
    int shade = ashfoxRoomShadow(at,p,d,cosine > 0.0 && projected > 0.0);
    if (shade == ASHFOX_PARTITION) continue;
    float omega = projected / (PI*r2 + projected);
    flux += ashfoxRoomData(i+3).rgb * uAshfoxRoomAlbedo * inverseArea;
    if (cosine > 0.0 && shade == 0)
      skyAccess += hi.w * omega * cosine;
  }
  // Only the visible fraction of the sky contributes filtered reflections.
  skyAccess = min(skyAccess, 1.0);
  return flux + uAshfoxRoomSky * skyAccess;
}

#if NUM_POINT_LIGHTS > 0
#define ASHFOX_LAMP_ROOMS
uniform ivec2 uAshfoxLampPool;
uniform vec3 uAshfoxLampRooms[2 * NUM_POINT_LIGHTS];
// A receiver in the room stays lit even when seen through a window from outside.
bool ashfoxInLampRoom(int i, vec3 p) {
  vec3 lo = uAshfoxLampRooms[2 * i];
  vec3 hi = uAshfoxLampRooms[2 * i + 1];
  if (lo.x == hi.x) return true;
  return all(greaterThan(p, lo)) && all(lessThan(p, hi));
}

#endif
// @section weather_pars
uniform float uAshfoxRainIntensity;
uniform float uAshfoxSurfaceWetness;
uniform float uAshfoxSnowIntensity;
uniform float uAshfoxPuddleCoverage;
uniform float uAshfoxRippleTime;
uniform highp sampler2D uAshfoxShoreMap;
uniform vec4 uAshfoxShoreGrid;
uniform vec4 uAshfoxShoreWaves[8];
uniform float uAshfoxShoreTime;
uniform vec4 uAshfoxWetTuning;
uniform vec4 uAshfoxWetRipple;

vec4 ashfoxShoreRead(int i) {
  return texelFetch(uAshfoxShoreMap, ivec2(i % 2048, i / 2048), 0);
}

int ashfoxShoreColumn(vec2 block) {
  vec4 grid = uAshfoxShoreGrid;
  uint mask = uint(grid.z) - 1u;
  for (uint level = 0u; level < uint(grid.w); ++level) {
    vec2 cell = floor(block / float(1u << level));
    vec2 tile = floor(cell / grid.x);
    uvec2 key = uvec2(ivec2(tile));
    uint at = ((key.x * 73856093u) ^ (key.y * 19349663u) ^ level) & mask;
    for (uint i = 0u; i <= mask; ++i) {
      vec4 entry = ashfoxShoreRead(int(at));
      if (entry.w == 0.0) break;
      if (all(equal(entry.xyz, vec3(tile, float(level))))) {
        ivec2 local = ivec2(cell - tile * grid.x);
        int index = local.x + local.y * int(grid.x);
        return int(ashfoxShoreRead(int(entry.w) + index / 4)[index % 4]);
      }
      at = (at + 1u) & mask;
    }
  }
  return 0;
}

float ashfoxShoreContact(vec3 point) {
  if (uAshfoxShoreGrid.z == 0.0) return 0.0;
  vec2 block = point.xz / uAshfoxShoreGrid.y;
  vec4 bounds = ashfoxShoreRead(int(uAshfoxShoreGrid.z));
  if (any(lessThan(block, bounds.xy)) || any(greaterThan(block, bounds.zw))) return 0.0;
  int column = ashfoxShoreColumn(block);
  float reach = 1.0;
  if (column == 0) {
    reach = 0.0;
    const vec2 dirs[4] = vec2[4](vec2(-1,0), vec2(1,0), vec2(0,-1), vec2(0,1));
    for (int i = 0; i < 4; ++i) {
      float w = dot(fract(block) - 0.5, dirs[i]) + 0.5;
      if (w <= reach) continue;
      int neighbor = ashfoxShoreColumn(block + dirs[i]);
      if (neighbor != 0) { column = neighbor; reach = w; }
    }
    if (column == 0) return 0.0;
  }
  float mean = float(column >> 4) * uAshfoxShoreGrid.y * 0.5;
  vec4 wave = uAshfoxShoreWaves[(column & 15) - 1];
  vec4 local = ashfoxWaterSurfaceAt(point.xz, mean, reach, wave.xy, uAshfoxShoreTime * wave.z);
  float fade = 1.0 - smoothstep(16.0, 56.0, distance(cameraPosition, vec3(point.x, mean, point.z)));
  return ashfoxWetBand(point.y - (local.x + local.y * fade), local.z);
}

// @section wetness
#ifndef ASHFOX_SHARED_WETNESS
#define ASHFOX_SHARED_WETNESS
// @ashfox:generated-start waterMotion
// @ashfox:generated-end waterMotion
// @ashfox:generated-start wetness
// @ashfox:generated-end wetness
#endif

// @section wetness_body
vec3 ashfoxRoomN = normalize(mat3(uAshfoxLampFrame) * vAshfoxWetNorm) * (gl_FrontFacing ? 1.0 : -1.0);
vec3 ashfoxReceiver = (uAshfoxLampFrame * vec4(vAshfoxWetPos, 1.0)).xyz + ashfoxRoomN * (uAshfoxRoomCell * 0.00025);
float ashfoxRoomWeight = 0.0;
int ashfoxRoom = 0;
#ifndef ASHFOX_TERRAIN_TILE
if (!uAshfoxOpenAir) ashfoxRoom = ashfoxReceiverRoom(ashfoxReceiver, ashfoxRoomN, ashfoxRoomWeight);
#endif
#ifdef ASHFOX_VOXEL_SHELL
float ashfoxExposure = voxelExposure();
float ashfoxFaceSky = voxelSky();
#else
float ashfoxExposure = vAshfoxSkyExposure;
float ashfoxFaceSky = vAshfoxSkyAccess;
#endif
float ashfoxSkyAtten = ashfoxFaceSky;
vec4 ashfoxRoomReturn = vec4(0.0);
int ashfoxFixtureCount = 0;
uint ashfoxVisible = 0u, ashfoxPane = 0u;
vec3 ashfoxIndirect = vec3(0.0);
vec3 ashfoxSunRay = vec3(0.0);
vec3 ashfoxKey = vec3(0.0);
#if NUM_DIR_LIGHTS > 0
float ashfoxRoomSun = 1.0;
ashfoxKey = directionalLights[0].color;
ashfoxSunRay = mat3(uAshfoxLampFrame) * transformDirectionByInverseViewMatrix(directionalLights[0].direction, viewMatrix);
#endif
if (ashfoxRoom != 0) {
  ashfoxRoomReturn = ashfoxRoomData(ashfoxRoom + 2);
  int start = int(ashfoxRoomReturn.z);
  vec3 lower = ashfoxRoomData(ashfoxRoom).xyz;
  vec3 extent = ashfoxRoomData(ashfoxRoom + 1).xyz - lower;
  ivec4 cells = ivec4(ashfoxRoomData(start));
  ivec3 grid = cells.xyz;
  ashfoxFixtureCount = cells.w;
  ivec3 idx = clamp(ivec3((ashfoxReceiver - lower)/extent*vec3(grid)),ivec3(0),grid - 1);
  uvec4 mask = uvec4(ashfoxRoomData(start + 1 + idx.x + grid.x*(idx.y+grid.y*idx.z)));
  ashfoxVisible = mask.x | (mask.y << 16u);
  ashfoxPane = mask.z | (mask.w << 16u);
  // An unpowered environment has no aperture radiance or sun ray to trace.
  bool keyOn = any(greaterThan(ashfoxKey,vec3(0.0)));
  ashfoxSkyAtten = 0.0;
  if (keyOn || any(greaterThan(uAshfoxRoomSky,vec3(0.0))))
    ashfoxIndirect = ashfoxRoomSky(ashfoxRoom,ashfoxReceiver,ashfoxRoomN,ashfoxRoomReturn.y/ashfoxRoomReturn.x,ashfoxSkyAtten);
  ashfoxSkyAtten = mix(ashfoxFaceSky, ashfoxSkyAtten, ashfoxRoomWeight);
  #if NUM_DIR_LIGHTS > 0
    ashfoxRoomSun = keyOn && dot(ashfoxRoomN,ashfoxSunRay) > 0.0 ? ashfoxRoomRay(ashfoxRoom,ashfoxReceiver,ashfoxSunRay*10000.0) : 0.0;
    ashfoxRoomSun = mix(1.0, ashfoxRoomSun, ashfoxRoomWeight);
  #endif
}
#if NUM_POINT_LIGHTS > 0
// A host scene can supply additional lights outside the world pool.
int ashfoxLampEnd = uAshfoxLampPool.x == NUM_POINT_LIGHTS ? uAshfoxLampPool.y : NUM_POINT_LIGHTS;
uint ashfoxLampMask = 0u;
#endif
// @section surface_weather
// r185's base mip applies to the dry substrate, before the film.
roughnessFactor = max(roughnessFactor, 0.0525);
float ashfoxWetFoot = max(length(dFdx(vAshfoxWetPos.xz)), length(dFdy(vAshfoxWetPos.xz)));
float ashfoxLocalFilmCov = 0.0;
float ashfoxPoolMask = 0.0;
#ifdef ASHFOX_TERRAIN_FLAGS
if ((ashfoxSurfaceFlags & 16u) == 0u && uAshfoxSnowIntensity > 0.0) {
  float snowCover = ashfoxWetSkyMask(ashfoxExposure, uAshfoxSnowIntensity, uAshfoxWetRipple.w)
    * max(normalize(vAshfoxWetNorm).y, 0.0);
  diffuseColor.rgb = mix(diffuseColor.rgb, ASHFOX_SNOW_ALBEDO, snowCover);
  roughnessFactor = mix(roughnessFactor, ASHFOX_SNOW_ROUGHNESS, snowCover);
}
if ((ashfoxSurfaceFlags & 8u) == 0u)
#elif defined(ASHFOX_SCREEN_LAYER)
if (layerWet && uFoliage < 0.5 && uIsWater < 0.5)
#endif
if (uAshfoxSurfaceWetness > 0.0 || uAshfoxShoreGrid.z > 0.5) {
  vec3 ashfoxWetN = normalize(vAshfoxWetNorm);
  float ashfoxUpFacing = clamp(ashfoxWetN.y, -1.0, 1.0);
  float ashfoxSkyExp = clamp(ashfoxExposure, 0.0, 1.0);
  float ashfoxPorosity = (1.0 - metalnessFactor) * clamp(roughnessFactor, 0.15, 1.0);
  float ashfoxWall = 0.48;
  float ashfoxDarkening = 1.0;
  float ashfoxFloor = ASHFOX_WET_FLOOR;
#ifdef ASHFOX_TERRAIN_FLAGS
  ashfoxPorosity = float((ashfoxSurfaceFlags >> 6u) & 255u) / 255.0;
#elif defined(ASHFOX_SCREEN_LAYER)
  if (uHasLayerWetTex > 0.5 && vAtlasLayer >= -0.25) ashfoxPorosity = lpPorosity;
#endif
#if defined(ASHFOX_TERRAIN_FLAGS) || defined(ASHFOX_SCREEN_LAYER)
  ashfoxWall = ashfoxRelief.w;
  ashfoxDarkening = ashfoxRainResponse.z;
  ashfoxFloor = ashfoxRainResponse.w;
#endif
  // Precipitation strictly respects shelter (_SKY_EXPOSURE); bank capillary rise does not.
  float ashfoxRainWet = ashfoxWetSkyMask(ashfoxSkyExp, uAshfoxSurfaceWetness, uAshfoxWetRipple.w);
  float ashfoxShoreWet = ashfoxShoreContact(vAshfoxWetPos);
  // Separate absorbed moisture from eligible pooled water-film coverage (shared with G-buffer).
  float ashfoxRainAbsorb = ashfoxRainAbsorption(ashfoxRainWet, ashfoxUpFacing, ashfoxWall);
  float ashfoxAbsorbWet = max(ashfoxRainAbsorb, ashfoxShoreWet);
#if defined(ASHFOX_TERRAIN_FLAGS) || defined(ASHFOX_SCREEN_LAYER)
  if (metalnessFactor < 0.5) {
    ashfoxPoolMask = ashfoxSurfacePoolFilm(vAshfoxWetPos.xz, ashfoxNormAlpha, ashfoxPorosity,
      ashfoxRainWet, uAshfoxPuddleCoverage, ashfoxUpFacing, ashfoxRainResponse.xy);
  }
#endif
  if (ashfoxAbsorbWet > 0.001 || ashfoxPoolMask > 0.001) {
    float ashfoxWetAmt = clamp(max(ashfoxAbsorbWet, ashfoxPoolMask), 0.0, 1.0);
    vec3 ashfoxWetAlbedo = metalnessFactor < 0.5
      ? ashfoxWetFilmAlbedo(diffuseColor.rgb, max(ashfoxRainAbsorb, ashfoxPoolMask) * ashfoxDarkening, ashfoxPorosity, ashfoxShoreWet)
      : diffuseColor.rgb;
    ashfoxLocalFilmCov = metalnessFactor < 0.5 ? ashfoxWetAmt : 0.0;
    roughnessFactor = ashfoxWetSurfaceRoughness(
      roughnessFactor,
      ashfoxRainAbsorb,
      ashfoxShoreWet,
      ashfoxPoolMask,
      ashfoxPorosity,
      ashfoxLocalFilmCov,
      uAshfoxWetTuning.y,
      ashfoxFloor
    );
    diffuseColor.rgb = ashfoxWetAlbedo;
    if (ashfoxPoolMask > 0.001) {
      vec3 ashfoxPoolWorldN = ashfoxWetPoolNormal(
        vAshfoxWetPos.xz,
        uAshfoxRippleTime,
        uAshfoxRainIntensity,
        uAshfoxWetRipple.xy,
        ashfoxWetFoot
      );
      vec3 ashfoxWetViewN = normalize(mat3(viewMatrix) * ashfoxPoolWorldN);
      normal = normalize(mix(normal, ashfoxWetViewN, ashfoxPoolMask));
    }
  }
}

// @section film_specular
if (ashfoxLocalFilmCov > 0.0) {
  float f0 = mix(0.04, 0.0203732, ashfoxLocalFilmCov);
  material.specularColor = mix(material.specularColor, vec3(f0), ashfoxPoolMask > 0.001 ? ashfoxPoolMask : ashfoxLocalFilmCov * 0.5);
  material.specularColorBlended = mix(material.specularColor, diffuseColor.rgb, material.metalness);
}
#ifdef ASHFOX_TERRAIN_FLAGS
ashfoxFilmCov = ashfoxLocalFilmCov;
#endif

// @section lights_body
if (ashfoxRoom != 0) {
  int gridAt = int(ashfoxRoomReturn.z);
  for (int j = 1; j <= ashfoxFixtureCount; ++j) {
    vec4 lamp = ashfoxRoomData(gridAt - 3*j);
    vec3 ray = lamp.xyz - ashfoxReceiver;
    float d2 = dot(ray, ray);
    if (d2 >= lamp.w*lamp.w) continue;
    int shade = ashfoxFixtureShadow(ashfoxRoom, ashfoxReceiver, ray, dot(ashfoxRoomN,ray) > 0.0, ashfoxRoomData(gridAt - 3*j + 2));
    if (shade == ASHFOX_PARTITION) continue;
    vec4 power = ashfoxRoomData(gridAt - 3*j + 1);
    float phase = uAshfoxRoomTime * 3.3 + lamp.y;
    float flicker = 1.0 + power.w * (sin(phase)*0.7 + sin(phase*2.63)*0.3);
    directLight.color = power.rgb * (flicker * getDistanceAttenuation(sqrt(d2), lamp.w, 2.0));
    ashfoxIndirect += ashfoxRoomBounce(directLight.color, d2, ashfoxRoomReturn.xy);
    if (shade != 0 || dot(ashfoxRoomN,ray) <= 0.0) continue;
    directLight.color *= ashfoxRoomWeight;
    directLight.direction = normalize(mat3(viewMatrix) * (ray * mat3(uAshfoxLampFrame)));
    directLight.visible = true;
    RE_Direct(directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight);
  }
  reflectedLight.indirectDiffuse = mix(reflectedLight.indirectDiffuse * ashfoxFaceSky,
    ashfoxIndirect * BRDF_Lambert(material.diffuseContribution), ashfoxRoomWeight);
} else {
  reflectedLight.indirectDiffuse *= ashfoxSkyAtten;
}
reflectedLight.indirectSpecular *= ashfoxSkyAtten;
#ifdef ASHFOX_CELL_LIGHT
reflectedLight.indirectDiffuse += BRDF_Lambert(material.diffuseContribution) * (vAshfoxCellBlock * vAshfoxCellBlock);
#endif
#include <aomap_fragment>

// @section frag_body
#ifdef USE_FOG
  if (uAshfoxUnderwater == 0.0) {
    vec4 fog = worldFog(vAshfoxWetPos, ashfoxSkyAtten);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, fog.rgb, fog.a);
  }
#endif
// Extinction-bounded analytical point-light haze clamped strictly inside each lamp's local sphere
// so warm lanterns cast tight HDR halos without washing distant hills or flat midtones yellow.
#if ( NUM_POINT_LIGHTS > 0 )
{
  float ashfoxHazeSigma = uAshfoxLampHazeParams.x;
  float ashfoxLocalExt = max(uAshfoxLampHazeParams.y, 0.01);
  float ashfoxRangeScale = clamp(uAshfoxLampHazeParams.z, 0.1, 1.0);
  float ashfoxHdrCap = max(uAshfoxLampHazeParams.w, 0.0);
  if (ashfoxHazeSigma > 0.0005 && ashfoxHdrCap > 0.0005 && uAshfoxUnderwater <= 0.001) {
    vec3 ashfoxRay = -vViewPosition;
    float ashfoxFragDist = length(ashfoxRay);
    if (ashfoxFragDist > 0.05) {
      vec3 ashfoxRayDir = ashfoxRay / ashfoxFragDist;
      float ashfoxAirExtSigma = max(uAerialFogDensity, 0.0);
      vec3 ashfoxWarmHaze = vec3(0.0);
      for (int i = 0; i < ashfoxLampEnd; i++) {
        vec3 toL = pointLights[i].position;
        float maxD = pointLights[i].distance > 0.0 ? pointLights[i].distance : 18.0;
        float localR = min(maxD * ashfoxRangeScale, 11.5);
        float t0 = clamp(dot(toL, ashfoxRayDir), 0.0, ashfoxFragDist);
        vec3 perp = toL - ashfoxRayDir * t0;
        float d2 = dot(perp, perp);
        if (d2 >= localR * localR) continue;
        if (ashfoxRoom == 0 ? !ashfoxInLampRoom(i, ashfoxReceiver) : (ashfoxLampMask & (1u << i)) == 0u) continue;
        float dPerp = sqrt(d2);
        // Integrate only across the chord intersecting this lamp's local scattering sphere.
        float rChord = sqrt(max(localR * localR - d2, 0.0));
        float tEnter = max(0.0, t0 - rChord);
        float tExit = min(ashfoxFragDist, t0 + rChord);
        if (tExit <= tEnter) continue;
        float visGate = 1.0 - smoothstep(localR * 0.25, localR, dPerp);
        float distGate = 1.0 - smoothstep(localR * 1.4, max(localR * 2.9, 24.0), ashfoxFragDist);
        float behindGate = 1.0 - smoothstep(t0 + localR * 0.65, t0 + localR * 2.1, ashfoxFragDist);
        float vis = visGate * mix(0.22, 1.0, max(distGate, behindGate));
        if (vis <= 0.001) continue;
        float b = sqrt(max(d2, 0.22));
        float scat = (atan((tExit - t0) / b) + atan((t0 - tEnter) / b)) / b;
        float ext = exp(-(t0 * ashfoxAirExtSigma + dPerp * ashfoxLocalExt));
        ashfoxWarmHaze += pointLights[i].color * (scat * vis * ext * ashfoxHazeSigma * 0.095);
      }
      // Keep warm point-light haze strictly additive within each lamp's local sphere; worldFog owns aerial scatter.
      vec3 ashfoxCapped = ashfoxWarmHaze / (vec3(1.0) + ashfoxWarmHaze / max(ashfoxHdrCap, 0.001));
      gl_FragColor.rgb += ashfoxCapped;
    }
  }
}
#endif
if (uAshfoxUnderwater > 0.0 && !uAshfoxWaterCapture) {
  gl_FragColor.rgb = ashfoxWaterPath(gl_FragColor.rgb, length(vViewPosition), 1.0);
}

// @section water_medium
uniform float uAshfoxUnderwater;
uniform bool uAshfoxWaterCapture;
uniform vec3 uAshfoxWaterExtinction;
uniform vec3 uAshfoxWaterScatter;

// Straight alpha gets coverage from the blend unit. Additive light has no scattering term.
vec3 ashfoxWaterPath(vec3 radiance, float meters, float scatterWeight) {
  vec3 tr = exp(-uAshfoxWaterExtinction * meters);
  return mix(uAshfoxWaterScatter * scatterWeight, radiance, tr);
}
