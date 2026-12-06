import { srgb, toLinear, type LinearRgb, type SrgbRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type VertexColorWriter } from '../../../../textures/vertexColor';
import { ARCHITECTURAL_PALETTES } from '../../../../compiler/world/village/profiles';
import type { WorldSettlementPalette } from '../../../../project/world/contract';
import type { WorldSynthArchetype } from '../../../../compiler/world/contract';
import { propRoleUvRect } from './worldAtlas';
import type { PropSurfaceRole } from './worldAtlasPbr';
import type { PropGeometry } from './worldPropVoxels';

interface MeshAcc {
  readonly pos: number[];
  readonly nrm: number[];
  readonly uv: number[];
  readonly col: VertexColorWriter;
  readonly idx: number[];
}

const makeAcc = (): MeshAcc => ({
  pos: [],
  nrm: [],
  uv: [],
  col: createVertexColorWriter(4),
  idx: [],
});

const finishAcc = (a: MeshAcc): PropGeometry => ({
  positions: a.pos,
  normals: a.nrm,
  uvs: a.uv,
  colors: a.col.finish(),
  indices: a.idx,
});

const emitQuad = (
  a: MeshAcc,
  v: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ],
  n: readonly [number, number, number],
  role: PropSurfaceRole,
  tint: LinearRgb,
  aoBot = 0.86,
  aoTop = 1.0,
): void => {
  const base = a.pos.length / 3;
  a.pos.push(...v);
  for (let i = 0; i < 4; i += 1) a.nrm.push(n[0], n[1], n[2]);
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  a.uv.push(u0, v1, u1, v1, u1, v0, u0, v0);
  a.col.corner(tint, aoBot, 1);
  a.col.corner(tint, aoBot, 1);
  a.col.corner(tint, aoTop, 1);
  a.col.corner(tint, aoTop, 1);
  a.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const emitBox = (
  a: MeshAcc,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  role: PropSurfaceRole,
  srgbTint: SrgbRgb,
): void => {
  const tint = toLinear(srgbTint);
  emitQuad(a, [x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1], [0, 0, 1], role, tint);
  emitQuad(a, [x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0], [0, 0, -1], role, tint);
  emitQuad(a, [x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1], [1, 0, 0], role, tint);
  emitQuad(a, [x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0], [-1, 0, 0], role, tint);
  emitQuad(a, [x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0], [0, 1, 0], role, tint, 1, 1);
  emitQuad(a, [x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1], [0, -1, 0], role, tint, 0.75, 0.75);
};

const emitTri = (
  a: MeshAcc,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  role: PropSurfaceRole,
  tint: LinearRgb,
): void => {
  const ux = p1[0] - p0[0];
  const uy = p1[1] - p0[1];
  const uz = p1[2] - p0[2];
  const vx = p2[0] - p0[0];
  const vy = p2[1] - p0[1];
  const vz = p2[2] - p0[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.max(1e-5, Math.hypot(nx, ny, nz));
  const base = a.pos.length / 3;
  a.pos.push(...p0, ...p1, ...p2);
  for (let i = 0; i < 3; i += 1) a.nrm.push(nx / len, ny / len, nz / len);
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  a.uv.push(u0, v1, u1, v1, (u0 + u1) * 0.5, v0);
  a.col.corner(tint, 0.9, 1);
  a.col.corner(tint, 0.9, 1);
  a.col.corner(tint, 1, 1);
  a.idx.push(base, base + 1, base + 2);
};

const emitGableRoof = (
  a: MeshAcc,
  hw: number,
  hd: number,
  yBase: number,
  yPeak: number,
  role: PropSurfaceRole,
  roofSrgb: SrgbRgb,
  gableSrgb: SrgbRgb,
): void => {
  const rTint = toLinear(roofSrgb);
  const gTint = toLinear(gableSrgb);
  const sLen = Math.hypot(hd, yPeak - yBase);
  const ny = hd / sLen;
  const nz = (yPeak - yBase) / sLen;
  emitQuad(
    a,
    [-hw, yBase, hd, hw, yBase, hd, hw, yPeak, 0, -hw, yPeak, 0],
    [0, ny, nz],
    role,
    rTint,
    0.88,
    1,
  );
  emitQuad(
    a,
    [hw, yBase, -hd, -hw, yBase, -hd, -hw, yPeak, 0, hw, yPeak, 0],
    [0, ny, -nz],
    role,
    rTint,
    0.88,
    1,
  );
  emitQuad(
    a,
    [-hw, yBase, -hd, hw, yBase, -hd, hw, yBase, hd, -hw, yBase, hd],
    [0, -1, 0],
    role,
    rTint,
    0.7,
    0.7,
  );
  emitTri(a, [hw, yBase, -hd], [hw, yBase, hd], [hw, yPeak, 0], 'prop_wood_plank', gTint);
  emitTri(a, [-hw, yBase, hd], [-hw, yBase, -hd], [-hw, yPeak, 0], 'prop_wood_plank', gTint);
};

const emitHipRoof = (
  a: MeshAcc,
  hw: number,
  hd: number,
  yBase: number,
  yPeak: number,
  ridgeHalf: number,
  role: PropSurfaceRole,
  roofSrgb: SrgbRgb,
): void => {
  const rTint = toLinear(roofSrgb);
  const sLen = Math.hypot(hd, yPeak - yBase);
  const ny = hd / sLen;
  const nz = (yPeak - yBase) / sLen;
  emitQuad(
    a,
    [-hw, yBase, hd, hw, yBase, hd, ridgeHalf, yPeak, 0, -ridgeHalf, yPeak, 0],
    [0, ny, nz],
    role,
    rTint,
  );
  emitQuad(
    a,
    [hw, yBase, -hd, -hw, yBase, -hd, -ridgeHalf, yPeak, 0, ridgeHalf, yPeak, 0],
    [0, ny, -nz],
    role,
    rTint,
  );
  emitTri(a, [hw, yBase, hd], [hw, yBase, -hd], [ridgeHalf, yPeak, 0], role, rTint);
  emitTri(a, [-hw, yBase, -hd], [-hw, yBase, hd], [-ridgeHalf, yPeak, 0], role, rTint);
  emitQuad(
    a,
    [-hw, yBase, -hd, hw, yBase, -hd, hw, yBase, hd, -hw, yBase, hd],
    [0, -1, 0],
    role,
    rTint,
    0.7,
    0.7,
  );
};

const STONE = srgb(0.54, 0.53, 0.51);
const DARK_STONE = srgb(0.4, 0.41, 0.43);
const TIMBER = srgb(0.4, 0.27, 0.17);
const WINDOW_GLOW = srgb(0.98, 0.8, 0.4);

const emitFacadeOpenings = (a: MeshAcc, yFloor: number, yTop: number, zFront: number): void => {
  emitBox(
    a,
    -0.11,
    yFloor,
    zFront - 0.02,
    0.11,
    yFloor + 0.18,
    zFront + 0.03,
    'prop_wood_plank',
    TIMBER,
  );
  for (const wx of [-0.3, 0.2]) {
    emitBox(
      a,
      wx,
      yTop - 0.16,
      zFront - 0.01,
      wx + 0.12,
      yTop - 0.04,
      zFront + 0.03,
      'prop_glass_glow',
      WINDOW_GLOW,
    );
  }
  for (const wx of [-0.28, 0.16]) {
    emitBox(
      a,
      wx,
      yTop - 0.16,
      -zFront - 0.03,
      wx + 0.12,
      yTop - 0.04,
      -zFront + 0.01,
      'prop_glass_glow',
      WINDOW_GLOW,
    );
  }
};

const toSrgb = (c: readonly [number, number, number]): SrgbRgb => srgb(c[0], c[1], c[2]);

type ArchSpec = {
  readonly palette: WorldSettlementPalette;
  readonly kind: WorldSynthArchetype | 'fort_wall' | 'fort_tower' | 'fort_gate';
  readonly variant: number;
};

const LEGACY_ARCH_SPECS: Readonly<Record<string, ArchSpec>> = {
  arch_rowhouse_warm: { palette: 'timber_stone', kind: 'rowhouse_gable', variant: 0 },
  arch_rowhouse_slate: { palette: 'masonry_slate', kind: 'rowhouse_hip', variant: 0 },
  arch_civic_keep: { palette: 'masonry_slate', kind: 'civic_keep', variant: 0 },
  arch_rural_cottage: { palette: 'timber_stone', kind: 'rural_homestead', variant: 0 },
  arch_fort_wall: { palette: 'masonry_slate', kind: 'fort_wall', variant: 0 },
  arch_fort_tower: { palette: 'masonry_slate', kind: 'fort_tower', variant: 0 },
  arch_fort_gate: { palette: 'masonry_slate', kind: 'fort_gate', variant: 0 },
};

const PALETTE_IDS = Object.keys(ARCHITECTURAL_PALETTES) as WorldSettlementPalette[];

const parseArchSpec = (asset: string): ArchSpec | null => {
  if (asset in LEGACY_ARCH_SPECS) return LEGACY_ARCH_SPECS[asset]!;
  if (!asset.startsWith('arch_')) return null;
  const rest = asset.slice(5);
  const palette = PALETTE_IDS.find((p) => rest.startsWith(`${p}_`));
  if (!palette) return null;
  const tail = rest.slice(palette.length + 1);
  if (tail === 'fort_wall' || tail === 'fort_tower' || tail === 'fort_gate') {
    return { palette, kind: tail, variant: 0 };
  }
  const lastUs = tail.lastIndexOf('_');
  if (lastUs < 0) return null;
  const kind = tail.slice(0, lastUs) as WorldSynthArchetype;
  const variant = Number(tail.slice(lastUs + 1));
  if (!Number.isFinite(variant)) return null;
  return { palette, kind, variant };
};

const buildModernBuilding = (
  palette: WorldSettlementPalette,
  kind: WorldSynthArchetype,
  variant: number,
): PropGeometry => {
  const spec = ARCHITECTURAL_PALETTES[palette];
  const a = makeAcc();
  const isTower = kind === 'modern_tower' || kind === 'civic_keep';
  const isPodium = kind === 'flat_podium';
  const wallRgb = toSrgb(
    isTower ? spec.civicWallTint : spec.wallTints[variant % spec.wallTints.length]!,
  );
  const roofRgb = toSrgb(
    isTower ? spec.civicRoofTint : spec.roofTints[variant % spec.roofTints.length]!,
  );
  const frameRgb = srgb(0.24, 0.27, 0.31);
  const glassRgb = palette === 'modular_alloy' ? srgb(0.28, 0.74, 0.9) : srgb(0.36, 0.58, 0.76);
  const topY = isTower ? 0.92 : isPodium ? 0.8 : 0.84;
  emitBox(a, -0.5, -0.22, -0.48, 0.5, 0.1, 0.48, 'prop_stone_cut', frameRgb);
  if (isPodium) {
    emitBox(a, -0.5, 0.1, -0.48, 0.5, 0.36, 0.48, 'prop_stone_cut', wallRgb);
    emitBox(a, -0.42, 0.36, -0.4, 0.42, topY, 0.4, 'prop_stone_cut', wallRgb);
    emitBox(a, -0.44, 0.16, -0.49, 0.44, 0.3, 0.49, 'prop_glass_glow', glassRgb);
    emitBox(a, -0.43, 0.46, -0.41, 0.43, 0.68, 0.41, 'prop_glass_glow', glassRgb);
    emitBox(a, -0.45, topY, -0.43, 0.45, topY + 0.05, 0.43, 'prop_stone_cut', roofRgb);
    return finishAcc(a);
  }
  emitBox(a, -0.48, 0.1, -0.46, 0.48, topY, 0.46, 'prop_stone_cut', wallRgb);
  for (const bandY of [0.18, 0.38, 0.58, 0.76]) {
    if (bandY + 0.12 <= topY) {
      emitBox(a, -0.49, bandY, -0.47, 0.49, bandY + 0.12, 0.47, 'prop_glass_glow', glassRgb);
    }
  }
  for (const mx of [-0.49, -0.18, 0.14, 0.45]) {
    emitBox(a, mx, 0.1, -0.48, mx + 0.04, topY, 0.48, 'prop_stone_cut', frameRgb);
  }
  emitBox(a, -0.51, topY, -0.49, 0.51, topY + 0.05, 0.49, 'prop_stone_cut', roofRgb);
  emitBox(a, -0.22, topY + 0.05, -0.22, 0.22, topY + 0.14, 0.22, 'prop_stone_cut', frameRgb);
  return finishAcc(a);
};

const buildTraditionalBuilding = (
  palette: WorldSettlementPalette,
  kind: WorldSynthArchetype,
  variant: number,
): PropGeometry => {
  const spec = ARCHITECTURAL_PALETTES[palette];
  const a = makeAcc();
  const isCivic = kind === 'civic_keep';
  const wallRgb = toSrgb(
    isCivic ? spec.civicWallTint : spec.wallTints[variant % spec.wallTints.length]!,
  );
  const roofRgb = toSrgb(
    isCivic ? spec.civicRoofTint : spec.roofTints[variant % spec.roofTints.length]!,
  );
  const baseRgb = palette === 'timber_stone' ? STONE : DARK_STONE;
  const roofRole: PropSurfaceRole = palette === 'masonry_slate' ? 'prop_stone_cut' : 'prop_thatch';
  const yWallTop = kind === 'rural_homestead' ? 0.58 : 0.74;
  const yPeak = Math.min(1.12, yWallTop + 0.12 + spec.roofPitch * 0.34);
  emitBox(a, -0.5, -0.22, -0.47, 0.5, 0.12, 0.47, 'prop_stone_cut', baseRgb);
  emitBox(a, -0.49, 0.12, -0.46, 0.49, yWallTop, 0.46, 'prop_wood_plank', wallRgb);
  if (palette === 'timber_stone' && kind === 'rowhouse_gable') {
    for (const tx of [-0.5, 0, 0.46]) {
      emitBox(a, tx, 0.36, -0.48, tx + 0.04, yWallTop, 0.48, 'prop_wood_plank', TIMBER);
    }
  }
  if (kind === 'rowhouse_hip' || isCivic) {
    emitHipRoof(a, 0.53, 0.51, yWallTop, yPeak, 0.24, roofRole, roofRgb);
  } else {
    emitGableRoof(a, 0.53, 0.51, yWallTop, yPeak, roofRole, roofRgb, wallRgb);
  }
  if (spec.roofPitch > 0.25) {
    emitBox(
      a,
      0.22,
      yWallTop + 0.04,
      -0.18,
      0.35,
      yPeak + 0.04,
      -0.05,
      'prop_stone_cut',
      DARK_STONE,
    );
  }
  emitFacadeOpenings(a, 0.1, yWallTop - 0.08, 0.46);
  return finishAcc(a);
};

const buildFortWall = (wallRgb: SrgbRgb, trimRgb: SrgbRgb): PropGeometry => {
  const a = makeAcc();
  emitBox(a, -0.5, -0.22, -0.5, 0.5, 0.86, 0.5, 'prop_stone_cut', wallRgb);
  emitBox(a, -0.5, 0.82, -0.54, 0.5, 0.88, 0.54, 'prop_stone_cut', trimRgb);
  for (let mx = -0.45; mx <= 0.35; mx += 0.3) {
    emitBox(a, mx, 0.88, 0.38, mx + 0.14, 1.0, 0.52, 'prop_stone_cut', wallRgb);
    emitBox(a, mx, 0.88, -0.52, mx + 0.14, 1.0, -0.38, 'prop_stone_cut', wallRgb);
  }
  return finishAcc(a);
};

const buildFortTower = (wallRgb: SrgbRgb, roofRgb: SrgbRgb, pitched: boolean): PropGeometry => {
  const a = makeAcc();
  emitBox(a, -0.5, -0.22, -0.5, 0.5, 0.18, 0.5, 'prop_stone_cut', DARK_STONE);
  emitBox(a, -0.44, 0.18, -0.44, 0.44, 0.84, 0.44, 'prop_stone_cut', wallRgb);
  emitBox(a, -0.5, 0.84, -0.5, 0.5, 0.92, 0.5, 'prop_stone_cut', roofRgb);
  for (const sx of [-0.46, -0.08, 0.3]) {
    emitBox(a, sx, 0.92, 0.38, sx + 0.14, 1.02, 0.5, 'prop_stone_cut', wallRgb);
    emitBox(a, sx, 0.92, -0.5, sx + 0.14, 1.02, -0.38, 'prop_stone_cut', wallRgb);
  }
  if (pitched) emitHipRoof(a, 0.42, 0.42, 0.92, 1.15, 0.02, 'prop_stone_cut', roofRgb);
  return finishAcc(a);
};

const buildFortGate = (wallRgb: SrgbRgb, trimRgb: SrgbRgb): PropGeometry => {
  const a = makeAcc();
  emitBox(a, -0.5, -0.22, -0.48, -0.32, 0.92, 0.48, 'prop_stone_cut', trimRgb);
  emitBox(a, 0.32, -0.22, -0.48, 0.5, 0.92, 0.48, 'prop_stone_cut', trimRgb);
  emitBox(a, -0.32, 0.54, -0.44, 0.32, 0.9, 0.44, 'prop_stone_cut', wallRgb);
  emitBox(a, -0.32, 0.5, -0.46, 0.32, 0.56, 0.46, 'prop_wood_plank', TIMBER);
  for (let mx = -0.46; mx <= 0.36; mx += 0.26) {
    emitBox(a, mx, 0.9, 0.36, mx + 0.12, 1.0, 0.48, 'prop_stone_cut', wallRgb);
    emitBox(a, mx, 0.9, -0.48, mx + 0.12, 1.0, -0.36, 'prop_stone_cut', wallRgb);
  }
  return finishAcc(a);
};

const buildArchLod1 = (hasPitch: boolean, wallRgb: SrgbRgb, roofRgb: SrgbRgb): PropGeometry => {
  const a = makeAcc();
  emitBox(a, -0.5, -0.2, -0.48, 0.5, 0.74, 0.48, 'prop_stone_cut', wallRgb);
  if (hasPitch) emitGableRoof(a, 0.52, 0.5, 0.74, 1.02, 'prop_thatch', roofRgb, wallRgb);
  else emitBox(a, -0.51, 0.74, -0.49, 0.51, 0.8, 0.49, 'prop_stone_cut', roofRgb);
  return finishAcc(a);
};

const buildFromSpec = (s: ArchSpec): PropGeometry => {
  const pal = ARCHITECTURAL_PALETTES[s.palette];
  const wallRgb = toSrgb(pal.civicWallTint);
  const roofRgb = toSrgb(pal.civicRoofTint);
  if (s.kind === 'fort_wall') return buildFortWall(wallRgb, roofRgb);
  if (s.kind === 'fort_tower') return buildFortTower(wallRgb, roofRgb, pal.roofPitch > 0.22);
  if (s.kind === 'fort_gate') return buildFortGate(wallRgb, DARK_STONE);
  return s.kind === 'flat_podium' || s.kind === 'modern_tower' || pal.roofPitch <= 0.22
    ? buildModernBuilding(s.palette, s.kind, s.variant)
    : buildTraditionalBuilding(s.palette, s.kind, s.variant);
};

const archCache = new Map<string, PropGeometry>();
const archLod1Cache = new Map<string, PropGeometry>();

/** Returns true when `asset` is a unit-scaled architectural/fortification archetype. */
export const isArchAsset = (asset: string): boolean => parseArchSpec(asset) !== null;

/** Builds and memoizes a unit-normalized architectural or fortification geometry. */
export const buildArchGeometry = (asset: string): PropGeometry | null => {
  const spec = parseArchSpec(asset);
  if (!spec) return null;
  let geo = archCache.get(asset);
  if (!geo) {
    geo = buildFromSpec(spec);
    archCache.set(asset, geo);
  }
  return geo;
};

/** Builds and memoizes simplified LOD1 proxy geometry for an architectural archetype. */
export const buildArchLod1Geometry = (asset: string): PropGeometry | null => {
  const s = parseArchSpec(asset);
  if (!s) return null;
  let geo = archLod1Cache.get(asset);
  if (!geo) {
    const pal = ARCHITECTURAL_PALETTES[s.palette];
    const hasPitch =
      pal.roofPitch > 0.22 &&
      s.kind !== 'flat_podium' &&
      s.kind !== 'modern_tower' &&
      s.kind !== 'fort_wall' &&
      s.kind !== 'fort_gate';
    const wallRgb = toSrgb(
      s.kind === 'civic_keep' || s.kind.startsWith('fort_')
        ? pal.civicWallTint
        : pal.wallTints[s.variant % pal.wallTints.length]!,
    );
    const roofRgb = toSrgb(
      s.kind === 'civic_keep' || s.kind.startsWith('fort_')
        ? pal.civicRoofTint
        : pal.roofTints[s.variant % pal.roofTints.length]!,
    );
    geo = buildArchLod1(hasPitch, wallRgb, roofRgb);
    archLod1Cache.set(asset, geo);
  }
  return geo;
};
