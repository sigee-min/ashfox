import { facingToward, type PlannedVillage, type Xz } from './contract';

const slotCrossroads = (
  idx: number,
  plazaCenter: Xz,
  plazaRadius: number,
  axisRad: number,
  footprint: readonly [number, number],
): { readonly pos: Xz; readonly facingDeg: number } => {
  const arm = idx % 4;
  const tier = Math.floor(idx / 4);
  const armAngle = axisRad + (arm * Math.PI) / 2;
  const [ax, az] = [Math.sin(armAngle), Math.cos(armAngle)];
  const [px, pz] = [Math.cos(armAngle), -Math.sin(armAngle)];
  const along = plazaRadius + 5.5 + footprint[0] * 0.5 + tier * 17;
  const lat = (tier % 2 === 0 ? 1 : -1) * (4.0 + footprint[1] * 0.5);
  const pos: Xz = [plazaCenter[0] + ax * along + px * lat, plazaCenter[1] + az * along + pz * lat];
  return {
    pos,
    facingDeg: facingToward(pos, [plazaCenter[0] + ax * along, plazaCenter[1] + az * along]),
  };
};

const slotMainStreet = (
  idx: number,
  plazaCenter: Xz,
  plazaRadius: number,
  axisRad: number,
  footprint: readonly [number, number],
): { readonly pos: Xz; readonly facingDeg: number } => {
  const [fx, fz] = [Math.sin(axisRad), Math.cos(axisRad)];
  const [rx, rz] = [Math.cos(axisRad), -Math.sin(axisRad)];
  const side = idx % 2 === 0 ? 1 : -1;
  const pair = Math.floor(idx / 2);
  const sign = pair % 2 === 0 ? 1 : -1;
  const mag = pair === 0 ? plazaRadius + 6 : plazaRadius + 6 + Math.ceil(pair / 2) * 18;
  const along = sign * mag;
  const lat = side * (4.2 + footprint[1] * 0.5);
  const pos: Xz = [plazaCenter[0] + fx * along + rx * lat, plazaCenter[1] + fz * along + rz * lat];
  return {
    pos,
    facingDeg: facingToward(pos, [plazaCenter[0] + fx * along, plazaCenter[1] + fz * along]),
  };
};

const slotHillside = (
  idx: number,
  plazaCenter: Xz,
  plazaRadius: number,
  axisRad: number,
  footprint: readonly [number, number],
): { readonly pos: Xz; readonly facingDeg: number } => {
  const [fx, fz] = [Math.sin(axisRad), Math.cos(axisRad)];
  const [rx, rz] = [Math.cos(axisRad), -Math.sin(axisRad)];
  const tier = Math.floor(idx / 3);
  const along = ((idx % 3) - 1) * 18 + (tier % 2) * 6;
  const across = (tier === 0 ? 1 : tier === 1 ? -1 : 2) * (plazaRadius + 5 + footprint[1] * 0.5);
  const pos: Xz = [
    plazaCenter[0] + fx * along + rx * across,
    plazaCenter[1] + fz * along + rz * across,
  ];
  return { pos, facingDeg: facingToward(pos, plazaCenter) };
};

const slotPlazaRing = (
  idx: number,
  total: number,
  plazaCenter: Xz,
  plazaRadius: number,
  footprint: readonly [number, number],
  incomingDirs: readonly Xz[],
): { readonly pos: Xz; readonly facingDeg: number } => {
  const perRing = Math.max(1, Math.min(total, 6));
  const ring = Math.floor(idx / 6);
  const baseAng =
    incomingDirs.length > 0
      ? Math.atan2(incomingDirs[0]![0], incomingDirs[0]![1]) + Math.PI / perRing
      : 0.4;
  const ang = baseAng + ((idx % perRing) / perRing) * Math.PI * 2 + ring * 0.4;
  const rad = plazaRadius + 4.5 + footprint[1] * 0.5 + ring * 18;
  const pos: Xz = [plazaCenter[0] + Math.sin(ang) * rad, plazaCenter[1] + Math.cos(ang) * rad];
  return { pos, facingDeg: facingToward(pos, plazaCenter) };
};

export const idealSlotForPlan = (
  plan: PlannedVillage['plan'],
  idx: number,
  total: number,
  plazaCenter: Xz,
  plazaRadius: number,
  axisRad: number,
  footprint: readonly [number, number],
  incomingDirs: readonly Xz[],
): { readonly pos: Xz; readonly facingDeg: number } => {
  if (plan === 'crossroads')
    return slotCrossroads(idx, plazaCenter, plazaRadius, axisRad, footprint);
  if (plan === 'main_street')
    return slotMainStreet(idx, plazaCenter, plazaRadius, axisRad, footprint);
  if (plan === 'hillside') return slotHillside(idx, plazaCenter, plazaRadius, axisRad, footprint);
  return slotPlazaRing(idx, total, plazaCenter, plazaRadius, footprint, incomingDirs);
};

export const buildCandidateOffsets = (ideal: Xz, plazaCenter: Xz): readonly Xz[] => {
  const out: Xz[] = [ideal];
  const baseDist = Math.hypot(ideal[0] - plazaCenter[0], ideal[1] - plazaCenter[1]);
  const baseAng = Math.atan2(ideal[0] - plazaCenter[0], ideal[1] - plazaCenter[1]);
  for (const rOff of [0, 3, -3, 6, 10, 15, 21, 28]) {
    const r = Math.max(7, baseDist + rOff);
    for (const aDeg of [0, 12, -12, 24, -24, 40, -40, 65, -65, 95, -95, 135, -135, 180]) {
      const a = baseAng + (aDeg * Math.PI) / 180;
      out.push([plazaCenter[0] + Math.sin(a) * r, plazaCenter[1] + Math.cos(a) * r]);
    }
  }
  return out;
};

export const autoOrientForPlan = (
  plan: PlannedVillage['plan'],
  pos: Xz,
  plazaCenter: Xz,
  axisRad: number,
): number => {
  if (plan === 'main_street') {
    const [fx, fz] = [Math.sin(axisRad), Math.cos(axisRad)];
    const along = (pos[0] - plazaCenter[0]) * fx + (pos[1] - plazaCenter[1]) * fz;
    return facingToward(pos, [plazaCenter[0] + fx * along, plazaCenter[1] + fz * along]);
  }
  return facingToward(pos, plazaCenter);
};
