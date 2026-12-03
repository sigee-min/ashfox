import { TUNE } from './tune.js';
import { anchorOf } from './util.js';

/**
 * Thornhold Defence layout derived from the world manifest: the palisade line sits between the
 * thornhold gate towers, the horde leaves the goblin warren gate and charges across the
 * muster field. Outside the line is +Z (towards the warren).
 */

const FALLBACK = {
  thornhold: { x: 0, y: 6, z: -28 },
  warren: { x: 6, y: 3, z: 100, facingDeg: 180 },
  muster: { x: 2, y: 4, z: 42 },
};

export const buildLayout = (anchors) => {
  const hold = anchorOf(anchors, 'thornhold', FALLBACK.thornhold);
  const warren = anchorOf(anchors, 'warren_gate', FALLBACK.warren);
  const muster = anchorOf(anchors, 'muster_field', FALLBACK.muster);
  const { offset, gateHalf, perSide } = TUNE.line;
  const lineX = hold.x;
  const lineZ = hold.z + offset;
  const sectionWidth = TUNE.wall.width * TUNE.wall.scale;

  const sections = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < perSide; i += 1) {
      sections.push({ x: lineX + side * (gateHalf + sectionWidth * (i + 0.5)), z: lineZ, side, i });
    }
  }
  sections.sort((a, b) => a.x - b.x);

  // The warren gate is a large structure collider; the horde exits well in front of it.
  const facing = ((warren.facingDeg ?? 180) * Math.PI) / 180;
  const baseY = hold.y ?? 0;
  const exit = {
    x: warren.x + Math.sin(facing) * 11,
    y: warren.y ?? baseY,
    z: warren.z + Math.cos(facing) * 11,
  };

  // Ground y is refined by the height sampler where it matters; `y` keeps every point finite.
  const at = (dx, dz) => ({ x: lineX + dx, y: baseY, z: lineZ + dz });
  return {
    hold,
    warren,
    exit,
    muster: { x: muster.x, y: muster.y ?? baseY, z: muster.z },
    baseY,
    lineX,
    lineZ,
    gateHalf,
    sectionWidth,
    sections,
    gate: at(0, 1),
    playerSpawn: at(0, -5),
    rangerPosts: [at(-1.6, -1.4), at(1.6, -1.4), at(-9.5, -2)],
    magePosts: [at(-5, -10), at(5, -10)],
    raidZ: hold.z + 14,
    banners: [at(-5.6, -3.6), at(5.6, -3.6)],
    braziers: [at(-7.8, -5), at(7.8, -5)],
    ladderXs: [lineX - 11.3, lineX + 11.3],
  };
};

/** True when `p` stands outside the palisade (warren side). */
export const isOutside = (L, p) => p.z > L.lineZ;
