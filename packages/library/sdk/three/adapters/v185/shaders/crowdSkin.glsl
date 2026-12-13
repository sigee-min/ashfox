uniform sampler2D uBatTex;
uniform float uBatTime;
uniform vec3 uBatNormalScale;
attribute vec4 aBatClip;
attribute vec4 aBatState;
#ifndef USE_SKINNING
attribute vec4 skinIndex;
attribute vec4 skinWeight;
#endif
vec4 ashfoxBatTexel(int bone, int rowOff, int row) {
  return texelFetch(uBatTex, ivec2(bone * 3 + rowOff, row), 0);
}
void ashfoxBatFrame(out int r0, out int r1, out float frac) {
  float dur = max(aBatClip.z, 0.0001);
  float el = max(0.0, (uBatTime - aBatState.x) * aBatState.y);
  float loc = aBatClip.w > 0.5 ? mod(el, dur) : min(el, dur);
  float fmax = max(0.0, aBatClip.y - 1.0);
  float fr = clamp((loc / dur) * fmax, 0.0, fmax);
  r0 = int(aBatClip.x) + int(floor(fr));
  r1 = int(aBatClip.x) + int(min(floor(fr) + 1.0, fmax));
  frac = fract(fr);
}
// STEP visibility comes from r0. Only a visible-to-hidden edge needs
// the incoming sibling's full parent transform from the same panel.
int batNextBone(int bone, int r1, vec4 fromRow, out vec4 toRow) {
  toRow = fromRow;
  if (dot(fromRow.xyz, fromRow.xyz) == 0.0) return -1;
  toRow = ashfoxBatTexel(bone, 0, r1);
  if (dot(toRow.xyz, toRow.xyz) > 0.0) return bone;
  int width = int(textureSize(uBatTex, 0).x);
  int last = int(textureSize(uBatTex, 0).y) - 1;
  vec4 panel = ashfoxBatTexel(bone, 0, last);
  if (panel.z != -2.0) return -1;
  int address = int(panel.x * 256.0 + panel.y * 65536.0 + panel.w * 16777216.0) + r1;
  if (address < 0 || address >= last * width) return -1;
  vec4 link = ashfoxBatTexel(0, address % width, address / width);
  int candidate = int(link.x * 256.0 + link.y * 65536.0);
  if (link.z != 1.0 || candidate < 0 || candidate >= width / 3) return -1;
  toRow = ashfoxBatTexel(candidate, 0, r1);
  return candidate;
}
vec3 ashfoxSkinPos(vec3 pos) {
  float sw = skinWeight.x + skinWeight.y + skinWeight.z + skinWeight.w;
  if (sw <= 0.0 || aBatClip.y <= 0.0) return pos;
  int r0; int r1; float frac; ashfoxBatFrame(r0, r1, frac);
  vec4 p4 = vec4(pos, 1.0); vec3 acc = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    float w = i == 0 ? skinWeight.x : (i == 1 ? skinWeight.y : (i == 2 ? skinWeight.z : skinWeight.w));
    if (w <= 0.0) continue;
    float jf = i == 0 ? skinIndex.x : (i == 1 ? skinIndex.y : (i == 2 ? skinIndex.z : skinIndex.w));
    int bone = int(jf + 0.5);
    vec4 fromRow = ashfoxBatTexel(bone, 0, r0);
    vec4 toRow;
    int nextBone = batNextBone(bone, r1, fromRow, toRow);
    float blend = nextBone < 0 ? 0.0 : frac;
    if (nextBone < 0) nextBone = bone;
    vec4 c0 = mix(fromRow, toRow, blend);
    vec4 c1 = mix(ashfoxBatTexel(bone, 1, r0), ashfoxBatTexel(nextBone, 1, r1), blend);
    vec4 c2 = mix(ashfoxBatTexel(bone, 2, r0), ashfoxBatTexel(nextBone, 2, r1), blend);
    acc += w * vec3(dot(c0, p4), dot(c1, p4), dot(c2, p4));
  }
  return acc;
}
vec3 ashfoxSkinDir(vec3 dir, bool useCofactor) {
  float sw = skinWeight.x + skinWeight.y + skinWeight.z + skinWeight.w;
  if (sw <= 0.0 || aBatClip.y <= 0.0) return dir;
  int r0; int r1; float frac; ashfoxBatFrame(r0, r1, frac);
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    float w = i == 0 ? skinWeight.x : (i == 1 ? skinWeight.y : (i == 2 ? skinWeight.z : skinWeight.w));
    if (w <= 0.0) continue;
    float jf = i == 0 ? skinIndex.x : (i == 1 ? skinIndex.y : (i == 2 ? skinIndex.z : skinIndex.w));
    int bone = int(jf + 0.5);
    vec4 fromRow = ashfoxBatTexel(bone, 0, r0);
    vec4 toRow;
    int nextBone = batNextBone(bone, r1, fromRow, toRow);
    float blend = nextBone < 0 ? 0.0 : frac;
    if (nextBone < 0) nextBone = bone;
    vec4 c0 = mix(fromRow, toRow, blend);
    vec4 c1 = mix(ashfoxBatTexel(bone, 1, r0), ashfoxBatTexel(nextBone, 1, r1), blend);
    vec4 c2 = mix(ashfoxBatTexel(bone, 2, r0), ashfoxBatTexel(nextBone, 2, r1), blend);
    vec3 rn0 = c0.xyz * uBatNormalScale;
    vec3 rn1 = c1.xyz * uBatNormalScale;
    vec3 rn2 = c2.xyz * uBatNormalScale;
    if (useCofactor) {
      vec3 cf0 = cross(rn1, rn2); vec3 cf1 = cross(rn2, rn0); vec3 cf2 = cross(rn0, rn1);
      float sgn = dot(rn0, cf0) < 0.0 ? -1.0 : 1.0;
      acc += w * sgn * vec3(dot(cf0, dir), dot(cf1, dir), dot(cf2, dir));
    } else {
      acc += w * vec3(dot(rn0, dir), dot(rn1, dir), dot(rn2, dir));
    }
  }
  float dLen = length(acc); return dLen > 0.00001 ? acc / dLen : dir;
}
vec3 ashfoxSkinNormal(vec3 norm) { return ashfoxSkinDir(norm, true); }
vec3 ashfoxSkinTangent(vec3 tang) { return ashfoxSkinDir(tang, false); }
