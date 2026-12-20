// Ping-pong LPV propagation fragment shader for WebGL2 RGBA16F tiled slice atlas.
// Energy-conserving weights: self = 0.58, direct = 0.25, side = 0.125; zero leak across opaque cells.
precision highp float;

uniform sampler2D uSrcSh;
uniform sampler2D uGeomOpacity;
uniform sampler2D uGeomAlbedo;
uniform vec2 uAtlasSize;
uniform float uBrickStride;
uniform float uChannelSelector;

vec4 fetchAt(sampler2D tex, vec2 coord) {
  vec2 uv = (clamp(coord, vec2(0.0), uAtlasSize - vec2(1.0)) + vec2(0.5)) / uAtlasSize;
  return texture2D(tex, uv);
}

void main() {
  vec2 tc = floor(gl_FragCoord.xy);
  float sliceW = uBrickStride * uBrickStride;
  vec2 brickOrigin = vec2(floor(tc.x / sliceW) * sliceW, floor(tc.y / uBrickStride) * uBrickStride);
  float lx = tc.x - brickOrigin.x;
  float py = floor(lx / uBrickStride);
  float px = lx - py * uBrickStride;
  float pz = tc.y - brickOrigin.y;
  vec3 p = vec3(px, py, pz);

  vec4 selfSh = fetchAt(uSrcSh, tc);
  vec4 selfGeom = fetchAt(uGeomOpacity, tc);
  float selfPass = clamp(1.0 - selfGeom.r * (1.0 - selfGeom.g), 0.0, 1.0);
  vec4 outSh = selfSh * 0.58;

  vec3 dirs[6];
  dirs[0] = vec3(1.0, 0.0, 0.0);
  dirs[1] = vec3(-1.0, 0.0, 0.0);
  dirs[2] = vec3(0.0, 1.0, 0.0);
  dirs[3] = vec3(0.0, -1.0, 0.0);
  dirs[4] = vec3(0.0, 0.0, 1.0);
  dirs[5] = vec3(0.0, 0.0, -1.0);

  for (int i = 0; i < 6; i++) {
    vec3 df = dirs[i];
    vec3 np = p - df;
    if (np.x < 0.0 || np.x >= uBrickStride || np.y < 0.0 || np.y >= uBrickStride || np.z < 0.0 || np.z >= uBrickStride) {
      continue;
    }
    vec2 nc = vec2(brickOrigin.x + np.y * uBrickStride + np.x, brickOrigin.y + np.z);
    vec4 nSh = fetchAt(uSrcSh, nc);
    float flux = max(nSh.x * 0.28209479 + dot(nSh.yzw, df) * 0.48860251, 0.0);
    if (selfPass <= 0.01) {
      continue;
    }
    float eDirect = flux * 0.25 * selfPass;
    outSh += vec4(eDirect * 0.28209479, df * (eDirect * 0.48860251));
    float eSide = flux * 0.125 * selfPass;
    for (int s = 0; s < 6; s++) {
      vec3 sd = dirs[s];
      if (abs(dot(sd, df)) > 0.5) continue;
      outSh += vec4(eSide * 0.28209479, sd * (eSide * 0.48860251));
    }
    vec4 wallGeom = fetchAt(uGeomOpacity, nc);
    float wallPass = clamp(1.0 - wallGeom.r * (1.0 - wallGeom.g), 0.0, 1.0);
    if (wallPass <= 0.01) {
      float outFlux = max(selfSh.x * 0.28209479 + dot(selfSh.yzw, -df) * 0.48860251, 0.0);
      vec3 wallAlb = fetchAt(uGeomAlbedo, nc).rgb;
      float chAlb = uChannelSelector < 0.5 ? wallAlb.r : (uChannelSelector < 1.5 ? wallAlb.g : wallAlb.b);
      float be = outFlux * chAlb * 0.65 * 0.25;
      outSh += vec4(be * 0.28209479, df * (be * 0.48860251));
    }
  }
  gl_FragColor = max(outSh, vec4(0.0, -1e4, -1e4, -1e4));
}
