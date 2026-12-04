/**
 * Terrain queries for the viewer simulation platform: a voxel column height sampler over
 * the world's chunk height bins, and named anchors (settlements, placements, pois)
 * resolved from the world manifest.
 */

/**
 * Builds a ground sampler from a world manifest and its chunk height bins (Map<'cx_cz',
 * Uint16Array>) decoded with the manifest `heightBin` contract: the top of the rendered voxel
 * column under (x, z). Returns null outside the loaded chunks.
 */
export const createHeightSampler = (manifest, heightBins) => {
  if (!manifest || !heightBins || heightBins.size === 0) return () => null;
  const fmt = manifest.heightBin;
  if (!fmt || fmt.layout !== 'column_top_u16') {
    throw new Error('world manifest has no column_top_u16 heightBin contract; recompile the world');
  }
  const n = fmt.samplesPerAxis;
  const origin = -manifest.size / 2;
  const span = fmt.decodeMax - fmt.decodeMin;
  return (x, z) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const cx = Math.floor((x - origin) / manifest.chunkSize);
    const cz = Math.floor((z - origin) / manifest.chunkSize);
    const bin = heightBins.get(`${cx}_${cz}`);
    if (!bin) return null;
    const i = Math.min(n - 1, Math.floor((x - origin - cx * manifest.chunkSize) / fmt.spacing));
    const k = Math.min(n - 1, Math.floor((z - origin - cz * manifest.chunkSize) / fmt.spacing));
    return fmt.decodeMin + (bin[k * n + i] / 65535) * span;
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
