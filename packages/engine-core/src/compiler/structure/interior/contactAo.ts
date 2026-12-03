import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import { DIRS6 } from '../gridQuery';
import { FACE_CORNER_TABLE } from '../mesh/lighting';
import type { InteriorSubVoxelIR, StyleDnaMood, SubVoxelBoxIR } from './contract';
import { boxYawCosSin, rotateBoxCorner } from './zoneRect';

const CASTER_TAGS = new Set(
  'leg,baseboard,plinth,beam,truss,pillar,furniture,chair,table'.split(','),
);

/** Mood-calibrated contact AO strength, used when `lighting { contact_ao_strength }` is absent. */
const CONTACT_AO_BY_MOOD: Readonly<Record<StyleDnaMood, number>> = {
  warm_hearth: 0.45,
  zen_daylight: 0.35,
  minimal_bright: 0.32,
  cyber_neon: 0.48,
  arcane_dusk: 0.5,
  sunbaked_ochre: 0.4,
};

export const resolveContactAoStrength = (mood: StyleDnaMood, override?: number): number =>
  override ?? CONTACT_AO_BY_MOOD[mood];

const isEmissiveBox = (b: SubVoxelBoxIR): boolean =>
  b.layer === 'emissive' ||
  'neon,led_strip,strip_light,emissive'
    .split(',')
    .some((k) => (b.semantic_tag ?? '').toLowerCase().includes(k));

const isContactCaster = (box: SubVoxelBoxIR): boolean => {
  if (box.contact_ao !== undefined) return true;
  const tag = (box.semantic_tag ?? '').toLowerCase();
  if (tag.length === 0) return false;
  for (const t of CASTER_TAGS) if (tag.includes(t)) return true;
  return false;
};

const boxDistSq16 = (box: SubVoxelBoxIR, x16: number, y16: number, z16: number): number => {
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  const [lx, ly, lz] = rotateBoxCorner(x16, y16, z16, box.pivot_16, cos, -sin);
  const dx = Math.max(0, box.from_16[0] - lx, lx - box.to_16[0]);
  const dy = Math.max(0, box.from_16[1] - ly, ly - box.to_16[1]);
  const dz = Math.max(0, box.from_16[2] - lz, lz - box.to_16[2]);
  return dx * dx + dy * dy + dz * dz;
};

const sampleContactAo = (
  casters: readonly SubVoxelBoxIR[],
  aoStrength: number,
  pt: Vec3,
  skipId: string,
): number => {
  let occl = 0;
  for (const c of casters) {
    if (c.id === skipId) continue;
    const d2 = boxDistSq16(c, pt[0], pt[1], pt[2]);
    if (d2 <= 9) occl = Math.min(1, occl + (c.contact_ao ?? 0.55) * (1 - d2 / 10));
  }
  return clamp01(1 - occl * aoStrength);
};

const bakeBoxContactAo = (
  box: SubVoxelBoxIR,
  casters: readonly SubVoxelBoxIR[],
  aoStrength: number,
): Float32Array => {
  const ao = new Float32Array(24);
  if (isEmissiveBox(box)) return ao.fill(1);
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  for (let f = 0; f < 6; f += 1) {
    const tbl = FACE_CORNER_TABLE[DIRS6[f]!];
    for (let c = 0; c < 4; c += 1) {
      const k = c * 3;
      const vx = tbl[k]! ? box.to_16[0] : box.from_16[0];
      const vy = tbl[k + 1]! ? box.to_16[1] : box.from_16[1];
      const vz = tbl[k + 2]! ? box.to_16[2] : box.from_16[2];
      const pt = rotateBoxCorner(vx, vy, vz, box.pivot_16, cos, sin);
      ao[f * 4 + c] = sampleContactAo(casters, aoStrength, pt, box.id);
    }
  }
  return ao;
};

/**
 * Per-corner linear contact AO (6 faces x 4 corners per SubVoxelBoxIR). A view-independent
 * occlusion scalar only: no face shade, bounce or sun light is baked into COLOR_0.
 */
export const bakeSubVoxelContactAo = (
  ir: InteriorSubVoxelIR,
  aoStrength: number,
): ReadonlyMap<string, Float32Array> => {
  const casters = ir.boxes.filter(isContactCaster);
  const result = new Map<string, Float32Array>();
  for (const box of ir.boxes) result.set(box.id, bakeBoxContactAo(box, casters, aoStrength));
  return result;
};
