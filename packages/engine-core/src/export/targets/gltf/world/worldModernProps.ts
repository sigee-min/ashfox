import { TAXI_YELLOW_COLOR } from '../../../../compiler/world/village';
import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { VoxelGrid } from './worldPropGrid';
import { MAT, box, pair, row, voxels, type PropBox, type PropMaterial } from './worldPropKit';

const tinted = (base: PropMaterial, tint: SrgbRgb): PropMaterial => ({ role: base.role, tint });

const DARK_STEEL = tinted(MAT.steel, srgb(0.2, 0.23, 0.27));
const ANODIZED = tinted(MAT.steel, srgb(0.34, 0.38, 0.44));
const HVAC_BODY = tinted(MAT.concrete, srgb(0.76, 0.77, 0.74));
const VEND_BODY = tinted(MAT.steel, srgb(0.84, 0.87, 0.91));
const DUMPSTER_GREEN = tinted(MAT.steel, srgb(0.2, 0.36, 0.26));
const GLASS_PANEL = tinted(MAT.water, srgb(0.56, 0.76, 0.86));
const TEAL_CLOTH = tinted(MAT.linen, srgb(0.16, 0.44, 0.48));
const NEON_CYAN = tinted(MAT.led, srgb(0.18, 0.94, 1));
const NEON_MAGENTA = tinted(MAT.led, srgb(1, 0.24, 0.78));
const NEON_AMBER = tinted(MAT.glow, srgb(1, 0.68, 0.16));
const SIGNAL_RED = tinted(MAT.ember, srgb(1, 0.2, 0.16));
const SIGNAL_GREEN = tinted(MAT.fel, srgb(0.2, 0.96, 0.45));

/** Tall dark-steel mast + cantilever arm + emissive R/A/G signal heads + pedestrian box. */
export const buildTrafficSignal = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.concrete, [-2, 0, -2], [2, 1, 2]),
    box(DARK_STEEL, [-1, 2, -1], [1, 32, 1]),
    box(DARK_STEEL, [-1, 16, 1], [1, 20, 2]),
    box(SIGNAL_RED, [0, 19, 2]),
    box(MAT.led, [0, 17, 2]),
    box(DARK_STEEL, [0, 31, 0], [0, 32, 6]),
    box(DARK_STEEL, [-1, 25, 4], [1, 31, 6]),
    box(SIGNAL_RED, [0, 29, 6]),
    box(NEON_AMBER, [0, 27, 6]),
    box(SIGNAL_GREEN, [0, 26, 6]),
    box(SIGNAL_RED, [0, 29, 4]),
    box(NEON_AMBER, [0, 27, 4]),
    box(SIGNAL_GREEN, [0, 26, 4]),
  ]);

/** Anodized steel frame + glass roof/back panel + bench + emissive transit route lightbox. */
export const buildBusShelter = (): VoxelGrid =>
  voxels(0.12, [
    pair(ANODIZED, [11, 0, -4], [11, 19, -4]),
    pair(ANODIZED, [11, 0, 3], [11, 19, 3]),
    box(ANODIZED, [-11, 19, -4], [11, 20, 4]),
    box(GLASS_PANEL, [-10, 20, -3], [10, 20, 3]),
    box(GLASS_PANEL, [-10, 2, -4], [10, 18, -4]),
    box(ANODIZED, [-10, 1, -4], [10, 1, -4]),
    box(MAT.concrete, [-8, 4, -3], [5, 4, -1]),
    box(ANODIZED, [-7, 0, -3], [-6, 3, -1]),
    box(ANODIZED, [3, 0, -3], [4, 3, -1]),
    box(DARK_STEEL, [9, 5, -3], [11, 17, 2]),
    box(NEON_CYAN, [9, 7, -2], [9, 15, 1]),
    box(MAT.led, [11, 7, -2], [11, 15, 1]),
  ]);

/** Recessed iron tree grate surround + slender urban street tree trunk & manicured crown. */
export const buildStreetTreeGrate = (): VoxelGrid =>
  voxels(0.14, [
    box(MAT.iron, [-4, 0, -4], [4, 0, 4]),
    box(MAT.soil, [-3, 0, -3], [3, 0, 3]),
    box(MAT.iron, [0, 0, -4], [0, 0, 4]),
    box(MAT.iron, [-4, 0, 0], [4, 0, 0]),
    box(MAT.log, [0, 1, 0], [0, 13, 0]),
    pair(DARK_STEEL, [1, 1, 1], [1, 4, 1]),
    pair(DARK_STEEL, [1, 1, -1], [1, 4, -1]),
    box(MAT.leaf, [-3, 12, -3], [3, 15, 3]),
    box(MAT.leaf, [-4, 14, -2], [4, 17, 2]),
    box(MAT.leaf, [-2, 14, -4], [2, 17, 4]),
    box(MAT.paleLeaf, [-2, 18, -2], [2, 19, 2]),
    box(MAT.paleLeaf, [-1, 20, -1], [1, 20, 1]),
  ]);

/** Illuminated sidewalk vending machine with bright beverage display front and dispensing slot. */
export const buildVendingMachine = (): VoxelGrid =>
  voxels(0.11, [
    box(DARK_STEEL, [-4, 0, -3], [4, 0, 3]),
    box(VEND_BODY, [-4, 1, -3], [4, 16, 2]),
    box(DARK_STEEL, [-3, 2, 2], [2, 4, 3]),
    box(MAT.coal, [-2, 2, 3], [1, 3, 3]),
    box(NEON_CYAN, [-3, 6, 3], [2, 14, 3]),
    box(MAT.crimson, [-2, 12, 3], [-1, 13, 3]),
    box(MAT.gold, [0, 12, 3], [1, 13, 3]),
    box(MAT.led, [-2, 8, 3], [1, 10, 3]),
    box(DARK_STEEL, [3, 6, 3], [3, 13, 3]),
    box(NEON_AMBER, [3, 10, 3]),
  ]);

/** Dark steel sidewalk recycling/trash receptacle with hooded chute. */
export const buildUrbanTrashBin = (): VoxelGrid =>
  voxels(0.1, [
    box(DARK_STEEL, [-2, 0, -2], [2, 10, 2]),
    box(ANODIZED, [-2, 6, -2], [2, 6, 2]),
    box(MAT.coal, [-1, 7, 2], [1, 9, 2]),
    box(MAT.coal, [-1, 7, -2], [1, 9, -2]),
    box(ANODIZED, [-2, 10, -1], [2, 10, 1]),
  ]);

/** Bistro table + two chairs + striped patio umbrella for wide commercial sidewalks. */
export const buildCafeTableSet = (): VoxelGrid =>
  voxels(0.12, [
    box(DARK_STEEL, [-2, 0, -2], [2, 0, 2]),
    box(DARK_STEEL, [0, 1, 0], [0, 6, 0]),
    box(MAT.paleWood, [-3, 7, -3], [3, 7, 3]),
    pair(DARK_STEEL, [5, 0, -1], [5, 3, 1]),
    pair(MAT.wood, [4, 4, -2], [6, 4, 2]),
    pair(DARK_STEEL, [6, 5, -2], [6, 8, 2]),
    box(ANODIZED, [0, 8, 0], [0, 17, 0]),
    row(7, (i) => {
      const cloth = i % 2 === 0 ? MAT.crimson : MAT.linen;
      const x = -6 + i * 2;
      const xEnd = Math.min(6, x + 1);
      return [box(cloth, [x, 17, -6], [xEnd, 17, 6]), box(cloth, [x, 18, -4], [xEnd, 18, 4])];
    }),
    box(MAT.crimson, [-2, 19, -2], [2, 19, 2]),
  ]);

/** Concrete utility pole with steel cross-arm, ceramic insulators, and pole-mounted transformer. */
export const buildUtilityPole = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.concrete, [-1, 0, -1], [1, 44, 1]),
    box(ANODIZED, [-6, 40, 0], [6, 40, 0]),
    pair(DARK_STEEL, [3, 39, 0], [4, 39, 0]),
    box(MAT.linen, [-5, 41, 0]),
    box(MAT.linen, [0, 41, 0]),
    box(MAT.linen, [5, 41, 0]),
    box(ANODIZED, [1, 30, -1], [3, 36, 1]),
    box(DARK_STEEL, [2, 37, 0]),
  ]);

const WIRE_HALF = 24;
const WIRE_Y = 41;
const WIRE_SAG_VOXELS = 3;

const wireSagAt = (x: number): number => Math.round(WIRE_SAG_VOXELS * (1 - (x / WIRE_HALF) ** 2));

const wireStrand = (z: number): readonly PropBox[] => {
  const parts: PropBox[] = [];
  let from = -WIRE_HALF;
  for (let x = -WIRE_HALF + 1; x <= WIRE_HALF + 1; x += 1) {
    if (x <= WIRE_HALF && wireSagAt(x) === wireSagAt(from)) continue;
    const y = WIRE_Y - wireSagAt(from);
    parts.push(box(DARK_STEEL, [from, y, z], [x - 1, y, z]));
    from = x;
  }
  return parts;
};

/** Three-strand overhead catenary wire span stretched pole-to-pole via `stretchX`. */
export const buildUtilityWire = (): VoxelGrid =>
  voxels(0.12, [wireStrand(-5), wireStrand(0), wireStrand(5)]);

/** Angled striped fabric canopy mounted along ground-floor shopfront eaves. */
export const buildShopAwning = (): VoxelGrid =>
  voxels(0.12, [
    box(DARK_STEEL, [-9, 26, -4], [9, 27, -4]),
    pair(DARK_STEEL, [9, 23, -4], [9, 25, 2]),
    row(10, (i) => {
      const cloth = i % 2 === 0 ? TEAL_CLOTH : MAT.linen;
      const x = -9 + i * 2;
      const xEnd = Math.min(9, x + 1);
      return [
        box(cloth, [x, 26, -4], [xEnd, 26, -2]),
        box(cloth, [x, 25, -1], [xEnd, 25, 1]),
        box(cloth, [x, 24, 2], [xEnd, 24, 4]),
        ...(i % 2 === 0 ? [box(cloth, [x, 23, 4], [xEnd, 23, 4])] : []),
      ];
    }),
  ]);

/** Projecting illuminated vertical blade sign in cyan & magenta/amber accents. */
export const buildNeonSignVertical = (): VoxelGrid =>
  voxels(0.11, [
    box(DARK_STEEL, [0, 26, -3], [0, 26, -1]),
    box(DARK_STEEL, [0, 38, -3], [0, 38, -1]),
    box(DARK_STEEL, [-1, 24, -2], [1, 40, 3]),
    box(NEON_CYAN, [-1, 25, -1], [-1, 39, 2]),
    box(NEON_CYAN, [1, 25, -1], [1, 39, 2]),
    box(NEON_MAGENTA, [-1, 30, 0], [-1, 34, 1]),
    box(NEON_MAGENTA, [1, 30, 0], [1, 34, 1]),
    box(NEON_AMBER, [0, 25, 3], [0, 39, 3]),
  ]);

/** Illuminated horizontal fascia neon sign mounted along storefront or alley eaves. */
export const buildNeonSignHorizontal = (): VoxelGrid =>
  voxels(0.11, [
    box(DARK_STEEL, [-8, 26, -1], [8, 32, 0]),
    box(NEON_MAGENTA, [-7, 27, 1], [7, 31, 1]),
    box(DARK_STEEL, [-6, 28, 1], [6, 30, 1]),
    box(NEON_CYAN, [-5, 29, 1], [-2, 29, 1]),
    box(NEON_AMBER, [0, 29, 1], [5, 29, 1]),
  ]);

const condenserBox = (y0: number): readonly PropBox[] => [
  box(HVAC_BODY, [-4, y0, -2], [3, y0 + 6, 1]),
  box(DARK_STEEL, [-3, y0 + 1, 2], [0, y0 + 5, 2]),
  box(ANODIZED, [-2, y0 + 2, 2], [-1, y0 + 4, 2]),
  box(DARK_STEEL, [2, y0 + 1, 2], [2, y0 + 5, 2]),
];

/** Stacked pair of louvered HVAC condenser units with fan grilles and copper refrigerant conduit. */
export const buildAcOutdoorUnit = (): VoxelGrid =>
  voxels(0.1, [
    pair(ANODIZED, [3, 0, -2], [4, 1, 2]),
    condenserBox(1),
    box(ANODIZED, [-4, 8, -2], [3, 8, 1]),
    condenserBox(9),
    box(MAT.bronze, [4, 2, -2], [4, 14, -1]),
    box(DARK_STEEL, [4, 5, -2], [4, 5, -1]),
    box(DARK_STEEL, [4, 11, -2], [4, 11, -1]),
  ]);

/** Vertical exposed utility conduit/drainpipe + wall meter box. */
export const buildAlleyPipes = (): VoxelGrid =>
  voxels(0.1, [
    box(ANODIZED, [-2, 0, -1], [-1, 28, 0]),
    box(DARK_STEEL, [-2, 6, -1], [-1, 6, 0]),
    box(DARK_STEEL, [-2, 14, -1], [-1, 14, 0]),
    box(DARK_STEEL, [-2, 22, -1], [-1, 22, 0]),
    box(MAT.rust, [1, 0, -1], [1, 26, -1]),
    box(DARK_STEEL, [0, 10, -1], [3, 15, 1]),
    box(MAT.led, [1, 12, 1], [2, 13, 1]),
  ]);

/** Lidded industrial metal dumpster for service lanes. */
export const buildAlleyDumpster = (): VoxelGrid =>
  voxels(0.12, [
    pair(DARK_STEEL, [5, 0, -3], [5, 0, -3]),
    pair(DARK_STEEL, [5, 0, 2], [5, 0, 2]),
    box(DUMPSTER_GREEN, [-6, 1, -4], [6, 9, 3]),
    pair(DARK_STEEL, [6, 4, -2], [6, 5, 1]),
    box(DARK_STEEL, [-6, 10, -4], [6, 10, 4]),
    box(DARK_STEEL, [-5, 11, -4], [5, 11, 1]),
  ]);

const srgbFromInt = (hex: number): SrgbRgb =>
  srgb(((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255);

const SEDAN_BODY_PALETTE: readonly PropMaterial[] = [
  tinted(MAT.steel, srgb(0.68, 0.72, 0.78)),
  tinted(MAT.steel, srgb(0.22, 0.29, 0.42)),
  tinted(MAT.steel, srgb(0.66, 0.2, 0.22)),
  tinted(MAT.steel, srgb(0.86, 0.87, 0.89)),
  tinted(MAT.steel, srgb(0.24, 0.26, 0.3)),
  tinted(MAT.steel, srgb(0.2, 0.38, 0.34)),
  tinted(MAT.steel, srgbFromInt(TAXI_YELLOW_COLOR)),
];
const VAN_WHITE = tinted(MAT.steel, srgb(0.88, 0.89, 0.9));
const SCOOTER_RED = tinted(MAT.steel, srgb(0.76, 0.2, 0.2));
const TIRE_RUBBER = tinted(MAT.coal, srgb(0.14, 0.15, 0.17));
const HEADLIGHT_GLASS = tinted(MAT.steel, srgb(0.92, 0.94, 0.96));
const TAILLIGHT_RED = tinted(MAT.crimson, srgb(0.72, 0.14, 0.14));

/** Deterministic palette index for a curbside parked sedan at world (x, z). */
export const parkedSedanVariant = (x: number, z: number): number => {
  const qx = Math.round(x * 100) | 0;
  const qz = Math.round(z * 100) | 0;
  let h = Math.imul(qx ^ 0x9e3779b1, 0x85ebca6b) ^ Math.imul(qz ^ 0xc2b2ae35, 0x27d4eb2d);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) % SEDAN_BODY_PALETTE.length;
};

/** Parked contemporary urban sedan with recessed wheels, cabin glass, and bumpers. */
export const buildParkedSedan = (variant = 0): VoxelGrid => {
  const count = SEDAN_BODY_PALETTE.length;
  const body = SEDAN_BODY_PALETTE[((variant % count) + count) % count]!;
  return voxels(0.16, [
    pair(TIRE_RUBBER, [4, 0, -7], [5, 2, -5]),
    pair(TIRE_RUBBER, [4, 0, 5], [5, 2, 7]),
    box(DARK_STEEL, [-4, 1, -10], [4, 1, 10]),
    box(body, [-5, 2, -10], [5, 5, 10]),
    box(DARK_STEEL, [-5, 2, 10], [5, 3, 10]),
    box(DARK_STEEL, [-5, 2, -10], [5, 3, -10]),
    pair(HEADLIGHT_GLASS, [3, 4, 10], [4, 4, 10]),
    pair(TAILLIGHT_RED, [3, 4, -10], [4, 4, -10]),
    box(GLASS_PANEL, [-4, 6, -5], [4, 8, 5]),
    box(body, [-4, 8, -4], [4, 8, 3]),
    pair(body, [4, 6, -5], [4, 7, -4]),
    pair(body, [4, 6, 3], [4, 7, 4]),
  ]);
};

/** Parked contemporary delivery/panel van with tall cargo box and cab windshield. */
export const buildParkedVan = (): VoxelGrid =>
  voxels(0.16, [
    pair(TIRE_RUBBER, [5, 0, -8], [5, 2, -6]),
    pair(TIRE_RUBBER, [5, 0, 6], [5, 2, 8]),
    box(DARK_STEEL, [-5, 1, -11], [5, 1, 11]),
    box(VAN_WHITE, [-5, 2, -11], [5, 11, 6]),
    box(VAN_WHITE, [-5, 2, 6], [5, 6, 11]),
    box(GLASS_PANEL, [-4, 7, 6], [4, 10, 9]),
    box(VAN_WHITE, [-5, 11, 6], [5, 11, 9]),
    box(ANODIZED, [-5, 5, -10], [5, 6, 5]),
    pair(HEADLIGHT_GLASS, [3, 4, 11], [4, 4, 11]),
    pair(TAILLIGHT_RED, [3, 4, -11], [4, 5, -11]),
  ]);

/** Parked urban delivery scooter with rear insulated cargo box and handlebars. */
export const buildDeliveryScooter = (): VoxelGrid =>
  voxels(0.11, [
    box(TIRE_RUBBER, [-1, 0, -6], [1, 3, -4]),
    box(TIRE_RUBBER, [-1, 0, 4], [1, 3, 6]),
    box(DARK_STEEL, [-2, 2, -4], [2, 3, 4]),
    box(SCOOTER_RED, [-2, 3, 2], [2, 7, 5]),
    box(DARK_STEEL, [-1, 5, -3], [1, 6, 1]),
    box(ANODIZED, [-3, 8, 4], [3, 9, 4]),
    box(HEADLIGHT_GLASS, [-1, 8, 5], [1, 9, 5]),
    box(VAN_WHITE, [-2, 6, -7], [2, 10, -3]),
    box(SCOOTER_RED, [-2, 10, -7], [2, 10, -3]),
    box(TAILLIGHT_RED, [-1, 5, -7], [1, 5, -7]),
  ]);
