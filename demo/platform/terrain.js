/**
 * Terrain queries for the viewer simulation platform: a bilinear height sampler over
 * the world's chunk height bins, and named anchors (settlements, placements, pois)
 * resolved from the world manifest.
 */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, u) => a + (b - a) * u;

/**
 * Builds a bilinear sampler from a world manifest and its chunk height bins: a
 * Map<'cx_cz', Uint16Array> of `(chunkQuads+1)^2` row-major (z outer) samples normalized
 * to heightMin..heightMax. Returns null outside the loaded chunks.
 */
export const createHeightSampler = (manifest, heightBins) => {
  if (!manifest || !heightBins || heightBins.size === 0) return () => null;
  const size = manifest.size || 256;
  const chunkSize = manifest.chunkSize || 64;
  const origin = -size / 2;
  const hMin = manifest.heightMin ?? 0;
  const span = Math.max(1e-3, (manifest.heightMax ?? 1) - hMin);
  return (x, z) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const cx = Math.floor((x - origin) / chunkSize);
    const cz = Math.floor((z - origin) / chunkSize);
    const bin = heightBins.get(`${cx}_${cz}`);
    if (!bin) return null;
    const n = Math.round(Math.sqrt(bin.length));
    const q = n - 1;
    const fx = ((x - origin - cx * chunkSize) / chunkSize) * q;
    const fz = ((z - origin - cz * chunkSize) / chunkSize) * q;
    const x0 = Math.max(0, Math.min(q - 1, Math.floor(fx)));
    const z0 = Math.max(0, Math.min(q - 1, Math.floor(fz)));
    const tx = clamp01(fx - x0);
    const tz = clamp01(fz - z0);
    const s = (i, k) => bin[k * n + i];
    const top = lerp(s(x0, z0), s(x0 + 1, z0), tx);
    const bottom = lerp(s(x0, z0 + 1), s(x0 + 1, z0 + 1), tx);
    return hMin + (lerp(top, bottom, tz) / 65535) * span;
  };
};

const fromPosition = (position, facingDeg) => ({
  x: position[0],
  y: position[1] ?? 0,
  z: position[2],
  facingDeg,
});

/**
 * Resolves named anchors from a world manifest: settlements (`name` → centre at pad
 * elevation with radius), their placements (`alias`) and pois (`name`). The result is a
 * function `name → {x,y,z,radius?,facingDeg?}` that throws on a missing name; it also
 * carries `has(name)`, `get(name)` (null when missing) and `names()`.
 */
export const createWorldAnchors = (manifest) => {
  const byName = new Map();
  for (const s of manifest?.settlements || []) {
    if (Array.isArray(s.at)) {
      const z = s.at.length >= 3 ? s.at[2] : s.at[1];
      byName.set(s.name, { x: s.at[0], y: s.padElevation ?? 0, z, radius: s.radius });
    }
    for (const p of s.placements || []) {
      if (Array.isArray(p.position)) byName.set(p.alias, fromPosition(p.position, p.facingDeg));
    }
  }
  for (const p of manifest?.pois || []) {
    if (Array.isArray(p.position)) byName.set(p.name, fromPosition(p.position, p.facingDeg));
  }
  const anchor = (name) => {
    const hit = byName.get(name);
    if (!hit) throw new Error(`World anchor "${name}" is missing from world ${manifest?.id}`);
    return hit;
  };
  anchor.has = (name) => byName.has(name);
  anchor.get = (name) => byName.get(name) ?? null;
  anchor.names = () => [...byName.keys()];
  return anchor;
};
