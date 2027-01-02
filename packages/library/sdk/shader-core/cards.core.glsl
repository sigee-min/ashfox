// One integer mix of the world cell. Every choice below comes from it.
uint ashfoxCellHash(int x, int y, int z) {
  uint h = (uint(x) * 0x8da6b343u) ^ (uint(y) * 0xd8163841u) ^ (uint(z) * 0xcb1ab31fu);
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return h ^ (h >> 16u);
}

// Least width, added width, spread, and jitter of a layout.
vec4 ashfoxCardSpread(int kind) {
  ashfoxCardSpreadRows()
  return vec4(0.0, 0.0, 0.0, 0.0);
}

// Turn, offset, lean, and height of a card. An absent card has no height.
vec4 ashfoxCardPose(int kind, int card) {
  ashfoxCardPoseRows()
  return vec4(0.0, 0.0, 0.0, 0.0);
}

// Any angle of the whole turn is equally likely.
float ashfoxCellTurn(uint h) {
  return float(h & 1023u) * (6.2831853 / 1024.0);
}

// The ground direction that the artwork of a card runs along.
vec2 ashfoxCardAlong(int kind, int card, uint h) {
  float loose = float((h >> uint(19 + 3 * card)) & 7u) / 3.5 - 1.0;
  float angle = ashfoxCellTurn(h) + (ashfoxCardPose(kind, card).x + loose * ashfoxCardSpread(kind).w) * 6.2831853;
  return vec2(cos(angle), sin(angle));
}

// A corner of a card in the cell whose low corner is at. An absent card shrinks to one point.
// The point runs from the left of the artwork and up from the root. Crop is the empty share above
// it and standing how far its page lets plants stand. Swing is the most the wind moves a tip on
// each axis and sway where it is now.
vec3 ashfoxCardPoint(
  vec3 at,
  int kind,
  int card,
  uint h,
  uint g,
  vec2 point,
  float crop,
  float standing,
  vec2 swing,
  vec2 sway
) {
  vec4 spread = ashfoxCardSpread(kind);
  vec4 pose = ashfoxCardPose(kind, card);
  if (pose.w == 0.0) return at;
  // The cell only spreads where each plant ends, before its page gives way.
  float kept = smoothstep(0.0, 0.5 + 0.5 * float(g >> 24u) / 255.0, standing);
  vec2 pull = vec2(float((g >> 8u) & 255u), float((g >> 16u) & 255u)) / 255.0 * 2.0 - 1.0;
  float turned = ashfoxCellTurn(h);
  float width = spread.x + spread.y * (float(g & 255u) / 255.0);
  // A plant that keeps to the centre fills its block instead. It widens as its cards turn away
  // from the sides of the block, so its span there stays the same, and leaves a margin.
  float fill = 1.0 - spread.z;
  float aside = abs(fract(turned / 0.7853982 + 0.5) - 0.5) * 0.7853982;
  width *= 1.0 + fill * (1.0 / cos(aside) - 1.0);
  vec2 edge = vec2(0.025, 0.025) * fill;
  // The shift takes what the turned cards leave of the cell. The square root moves most shifts
  // toward the ends of that room.
  float reach = max(abs(cos(turned + 0.7853982)), abs(sin(turned + 0.7853982))) * width * 0.5;
  vec2 room = vec2(0.5 - reach, 0.5 - reach);
  vec2 shift = sign(pull) * sqrt(abs(pull)) * room * spread.z;
  vec2 along = ashfoxCardAlong(kind, card, h);
  vec2 face = vec2(-along.y, along.x);
  // Where one side has less room than the swing, the whole swing moves inward: the tip stays in
  // its cell and sways as far as every other.
  vec2 inward = max(swing - room - shift, vec2(0.0, 0.0)) - max(swing - room + shift, vec2(0.0, 0.0));
  float mirror = ashfoxSelect((h & 0x40000u) != 0u, -1.0, 1.0);
  float rise = point.y * min((0.85 + 0.3 * float((h >> 10u) & 255u) / 255.0) * pose.w, 1.0 / max(1.0 - crop, 0.001));
  vec2 bent = along * (point.x - 0.5) * width * mirror + face * (pose.y + pose.z * point.y) + (sway + inward) * point.y;
  vec2 low = vec2(at.x, at.z);
  vec2 foot = clamp(low + 0.5 + shift + bent * kept, low + edge, low + 1.0 - edge);
  return vec3(foot.x, at.y + rise * kept, foot.y);
}
