// The one surface a ray bent at the water shows, followed through the drawn scene. Each renderer
// supplies, for its own depth and projection:
//   ashfoxWaterClip(point): the point in clip space.
//   ashfoxWaterSide(clip): one depth read. -1 before the drawn surface, 1 behind it, -2 before
//     empty sky, 2 outside the view.
//   ashfoxWaterSeen(clip): the surface drawn at that pixel, and the metres the point lies behind it.

// Share of the bend that keeps its end inside one edge of the view: all of it up to a tenth of the
// view from the edge, then evenly less, so the picture stays whole and no ray leaves it.
float ashfoxWaterEdge(vec2 straight, vec2 bent) {
  float start = straight.x / straight.y;
  float shift = start - bent.x / max(bent.y, 0.001);
  if (shift <= 0.0 || start - shift >= 0.2) { return 1.0; }
  float goal = 0.2 * start / (shift + 0.2);
  float share = (straight.x - goal * straight.y) / max(straight.x - bent.x + goal * (bent.y - straight.y), 0.00001);
  return clamp(share, 0.0, 1.0);
}

vec3 ashfoxWaterBend(vec3 origin, vec3 view, vec3 ray, float depth) {
  vec3 straight = origin + view * (depth / max(-view.y, 0.001));
  vec3 bent = origin + ray * (depth / max(-ray.y, 0.001));
  vec4 a = ashfoxWaterClip(straight);
  vec4 b = ashfoxWaterClip(bent);
  float low = min(ashfoxWaterEdge(vec2(a.w + a.y, a.w), vec2(b.w + b.y, b.w)), ashfoxWaterEdge(vec2(a.w - a.y, a.w), vec2(b.w - b.y, b.w)));
  float wide = min(ashfoxWaterEdge(vec2(a.w + a.x, a.w), vec2(b.w + b.x, b.w)), ashfoxWaterEdge(vec2(a.w - a.x, a.w), vec2(b.w - b.x, b.w)));
  return normalize(mix(straight, bent, min(low, wide)) - origin);
}

// Returns the first surface the ray meets, w = 1. A ray lost behind something nearer ends on the
// bottom last seen behind it. Without one, w = 0: the body's own scattered light.
// depth is the packed bottom below the origin, pixel the metres that one pixel covers there.
// 16 depth reads at most along the ray, and 5 where it passes behind a surface.
vec4 ashfoxWaterTransmission(vec3 origin, vec3 view, vec3 incoming, float depth, float pixel) {
  vec3 ray = incoming;
  float way = sign(ray.y);
  vec4 start = ashfoxWaterClip(origin);
  float reach = 160.0;
  float least = 0.0;
  if (way < 0.0) {
    float deep = 2.0 * depth;
    if (depth > 0.0) { ray = ashfoxWaterBend(origin, view, ray, depth); }
    if (depth <= 0.0) { deep = clamp(origin.y - ashfoxWaterSeen(start).y, 0.0, 64.0); }
    reach = deep / max(-ray.y, 0.001);
    // An object well above the packed bottom is not the bottom.
    least = 0.8 * depth;
  }
  vec4 along = ashfoxWaterClip(origin + ray) - start;
  float near = 0.0;
  float seen = -1.0;
  bool open = true;
  for (int i = 1; i <= 16; i++) {
    float far = reach * float(i * i) / 256.0;
    float side = ashfoxWaterSide(start + along * far);
    if (side < 0.0) {
      near = far;
      seen = side;
      open = true;
    } else if (open) {
      for (int j = 0; j < 5; j++) {
        float middle = 0.5 * (near + far);
        float inner = ashfoxWaterSide(start + along * middle);
        if (inner < 0.0) {
          near = middle;
          seen = inner;
        } else {
          far = middle;
          side = inner;
        }
      }
      if (side < 1.5) {
        vec4 hit = ashfoxWaterSeen(start + along * far);
        // A jump in depth or height larger than the last interval and one pixel is a silhouette.
        float gap = min(hit.w - 0.03, abs(hit.y - origin.y - ray.y * far));
        if (gap <= 2.0 * (far - near) + pixel + 0.02 && (hit.y - origin.y) * way > 0.0) {
          return vec4(hit.xyz, 1.0);
        }
      }
      open = false;
    }
    if (side > 1.5) { break; }
  }
  if (seen < -1.5) { return vec4(0.0); }
  vec4 held = ashfoxWaterSeen(start + along * near);
  if ((held.y - origin.y) * way <= least) { return vec4(0.0); }
  return vec4(held.xyz, 1.0);
}
