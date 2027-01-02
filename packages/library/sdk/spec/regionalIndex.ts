import { QUALITY_NAMES, type BloomSettings, type QualityGroups } from './quality.ts';
/**
 * The index of a regional world (#3720): one JSON record per line, a header, then every tile after
 * its children, then an end record. A runtime decides which tiles to show and when to load them.
 * It never decides what a tile holds, where something stands or how high water is.
 *
 * Positions are blocks in X and Z and half-block ticks in Y, from the terrain centre. A tile of
 * level `L` covers `tileBlocks * 2^L` blocks and is named by `(level, x, z)`. A container holds multiple tiles in postorder; each section has its byte range and digest. A point `p` of an archetype file, in
 * blocks, lands on `anchor + turn(p - pivot)` at the height of its placement; quarter turn 1
 * carries +Z to +X.
 *
 * A file over `WORLD_PART_MAX_BYTES` lies on disk as its parts and not as one file, the index
 * too: its record, or `current.json` for the index, holds the digest of each part.
 * `regionalPartPaths` names them. A tile pack is read by byte ranges, stays far below that size
 * and is never split.
 *
 * Files are named by place, not by content, and a change in one tile can rewrite its neighbours
 * too: the light of a finest tile reads 16 blocks past its border. A cache goes by the digests.
 *
 * The roots reach far beyond `bounds`. A tile wholly outside them is bare ground and water: it has
 * its mesh only, whatever its level, and no query answers from it. Those that touch them are finest.
 *
 * The header names one scene file, which holds what is true of the whole world. What a kind of
 * thing does, lights and gives off stands once in its archetype.
 *
 * No GLB of a world holds an image or a texture. Its pixels are KTX2 files (UASTC, zstd): the
 * arrays of the header for the ground, buildings and trees, and the maps of an archetype for its
 * models. They are sampled nearest when magnified.
 *
 * Module runs only the shared wire and part rules, so every host loads it as-is.
 */
import type { AmbientPresetId, WorldAmbientPresetMap } from './ambient.ts';
import { CARD_LAYOUT_NAMES, type CardLayoutName } from './cards.ts';
import type { ResolvedCamera } from './camera.ts';
import type { WorldTimeStage } from './timeStages.ts';
import { readTimeline } from './lookWire.ts';
import type { LookTimeKey } from './look.ts';
import {
  type RoomProgram,
  type AmbienceAcousticSpace,
  type WorldAmbiencePresetWire,
} from './ambience.ts';
import type { ResolvedWater } from './waterWire.ts';
import { WATER_BODY_KINDS, WATER_FOAM_STYLES } from './water.ts';
import { isLightAppearance, type WorldLightAppearance } from './lightFixtures.ts';
import { readArtDirectionContract, type ArtDirectionContract } from './artDirection.ts';
import {
  isSurfaceFamily,
  MAX_SURFACE_FAMILIES,
  surfaceFamilyKey,
  SURFACE_VARIATION_MASK,
  type SurfaceFamily,
  type SurfaceResponse,
  type SurfaceVariation,
} from './surface.ts';
import {
  isWireWhole,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';
import {
  REGIONAL_MAX_CONTAINERS,
  WORLD_DELIVERY_MAX_FILE_BYTES,
  WORLD_PART_MAX_BYTES,
  worldDeliveryPartPath,
} from './worldDelivery.ts';
import { checkPlanet } from './atmo.ts';
import type { WorldAtmosphereWire } from './lookWire.ts';

export const REGIONAL_INDEX_FORMAT = 'ashfox-regional-containers';
/** The index file of a generation. */
export const REGIONAL_INDEX_FILE = 'index.jsonl';
/**
 * The sections of a finest tile within the bounds, and of every other tile. A tile adds
 * `placements` where anything stands under it, and a finest one within the bounds `sub` where it has
 * a basement and `decoration` where small plants grow.
 */
export const REGIONAL_SECTIONS = {
  finest: ['mesh', 'height', 'nav', 'spatial', 'gi', 'ray'],
  parent: ['mesh'],
} as const;

/**
 * The order of the sections in a base pack.
 */
export const REGIONAL_SECTION_ORDER = [
  'mesh',
  'height',
  'nav',
  'sub',
  'spatial',
  'placements',
  'decoration',
  'gi',
  'ray',
] as const;

export const REGIONAL_BRICK_SIDE = 16;
export const wholeRegionalBricks = (blocks: number) =>
  blocks > 0 && blocks % REGIONAL_BRICK_SIDE === 0;

/**
 * Authenticated ranges are numbered in pack order. Identical slices in one
 * directory share their range. Coordinates and references live in the index.
 * A transform links to the same id in placements, with the first 64 SHA-256 bits as its u64.
 * Collision coordinates are local sixteenths. UV rows are row-major repeat transforms.
 */
export interface RegionalVoxelDirectory {
  packs: { file: RegionalFileRef; ranges: RegionalRange[] }[];
  bricks: {
    solid: boolean;
    at: RegionalPoint;
    palette: number;
    grid: number;
    light: number;
  }[];
  materials: {
    block: string;
    layer: number | null;
    albedo?: RegionalPoint;
    surface?: string;
    tint?: string;
    emission?: {
      joint: string;
      source: {
        color: RegionalPoint;
        intensity: number;
        radius: number;
      } | null;
    };
  }[];
  uv: number[][];
  collisions: {
    material: string;
    /** Explicit physical boxes in cell sixteenths, independent of rendered faces. */
    boxes?: readonly Box16[];
    /** AO, sky blocker, foliage, own sky sample, solid, raised barrier, emissive. */
    flags: number;
    climbable?: boolean;
    standable?: boolean;
  }[];
  transmissions: number[];
  /** Definition names addressed by the zero-cuboid entries in a brick palette. */
  blocks?: string[];
  placements?: { id: string; transform: number }[];
  /** Response policy only. The placement owns the resolved support. */
  supportLoss?: { prop: 'detach'; actor: 'release' };
  size?: RegionalPoint;
  originY?: number;
}

/** What a writer hands a publisher: `index` parts are appended, each `file` comes as its ordered pieces. */
export type RegionalOutput =
  | { readonly kind: 'file'; readonly path: string; readonly pieces: readonly Uint8Array[] }
  | { readonly kind: 'index'; readonly bytes: Uint8Array };

export interface RegionalFileRef {
  readonly path: string;
  /** Of the whole file, also where it is in parts; a reader checks it after joining them. */
  readonly bytes: number;
  readonly sha256: string;
  /** The digest of each part, in order, of a file that lies in parts. */
  readonly parts?: readonly string[];
}

/** `current.json` of a world directory. */
export interface RegionalIndexPage extends RegionalRange {
  readonly kind: 'metadata' | 'tiles' | 'roots' | 'archetypes' | 'flights' | 'propPages';
  /** Half-open interval of catalog ordinals. */
  readonly first?: number;
  readonly end?: number;
  /** Inclusive envelope of leaves on a tile page. */
  readonly leaves?: readonly [number, number, number, number];
}

export interface RegionalPointer {
  readonly pages: readonly RegionalIndexPage[];
  readonly partBytes?: number;
  readonly generation: string;
  readonly indexParts?: readonly string[];
}

/** The files on disk that hold a file, in order. */
export const regionalPartPaths = ({
  path,
  parts,
}: Pick<RegionalFileRef, 'path' | 'parts'>): readonly string[] =>
  parts ? parts.map((_, at) => worldDeliveryPartPath(path, at)) : [path];

/** A file as it lies on disk: whole, or cut into parts of at most `max` bytes. */
export const splitRegionalFile = (
  path: string,
  bytes: Uint8Array,
  max: number = WORLD_PART_MAX_BYTES,
): readonly { readonly path: string; readonly bytes: Uint8Array }[] =>
  bytes.length <= max
    ? [{ path, bytes }]
    : Array.from({ length: Math.ceil(bytes.length / max) }, (_, at) => ({
        path: worldDeliveryPartPath(path, at),
        bytes: bytes.subarray(at * max, (at + 1) * max),
      }));

/** The bytes of a file from what lies on disk; `read` takes each path of `regionalPartPaths`. */
export const joinRegionalFile = (
  file: Pick<RegionalFileRef, 'path' | 'parts'>,
  read: (path: string, at: number) => Uint8Array,
): Uint8Array => {
  const pieces = regionalPartPaths(file).map(read);
  if (pieces.length === 1) return pieces[0]!;
  const bytes = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    bytes.set(piece, offset);
    offset += piece.length;
  }
  return bytes;
};

export interface RegionalRange {
  readonly offset: number;
  readonly length: number;
  readonly sha256: string;
}

type RegionalPoint = readonly [number, number, number];

/**
 * The material extra `ashfoxArray` of a tile or an archetype: the array of the header it samples.
 * The layer of a vertex is `TEXCOORD_1.y * 255` on the ground and `COLOR_0.a * 255` on an
 * archetype, whose TEXCOORD_1 is the wind of its leaves and whose COLOR_0.rgb is a linear tint.
 * COLOR_0.a is that index and no opacity: a runtime keeps it out of alpha in every pass.
 * An archetype primitive with relief carries `_POM_BOUNDS`, the rectangle (uMin, vMin, uMax, vMax)
 * of its face in the units of TEXCOORD_0, laid out as `POM_BOUNDS_REPEAT_LAYOUT`. TEXCOORD_0 of an
 * archetype that samples an array is a normalized uint16, and the `uvScale` of the array turns it
 * into tiles; a face may repeat its tile. Relief fades within one to two texels of the face edge,
 * measured on the unwrapped UV as `min(uv - min, max - uv)`, never on `fract(uv)`: on a face smaller
 * than a tile the ray would otherwise reach into the repeated neighbour.
 * `TEXCOORD_1.x` of the ground is the contact ramp of `REGIONAL_CONTACT_AO`.
 *
 * A pane of glass has `ashfoxPane` and no `ashfoxArray`. It blends once by its material
 * alone, at every distance, and casts no shadow. The node of role `window_backing` there stands in
 * for unloaded rooms. Each batch carries its room ID in `ashfoxBackingRoom` so the runtime
 * can light it from that room's openings and active emitters until the interior takes over.
 */
export type RegionalArrayName = 'terrain' | 'archetype';

/**
 * The contact occlusion of the ground, on indirect light only and drawn without a texture:
 * `ao = clamp((TEXCOORD_1.x * texels - 0.5) / (texels - 1), 0, 1)`, and the light that stays is
 * `1 - strength * (1 - ao)`.
 */
export const REGIONAL_CONTACT_AO = { texels: 16, strength: 0.65 } as const;

/** The extras of a material of a world. */
export interface RegionalMaterialExtras {
  readonly ashfoxArray?: RegionalArrayName;
  readonly ashfoxRole?: 'leaf_block' | 'flora_ground' | 'scatter_solid';
  readonly ashfoxWater?: {
    readonly bodyIndex?: number;
    readonly flowSpeed?: number;
  };
  readonly ashfoxEmissionOnly?: { readonly gain: number };
  readonly ashfoxFlora?: {
    readonly windSway: boolean;
    readonly swayAmplitude: number;
    readonly swayFrequency: number;
  };
  readonly ashfoxSss?: { readonly power: number; readonly strength?: number };
  readonly ashfoxPane?: true;
  readonly ashfoxBackingRoom?: string;
}

export function validSurfaceBindings(extras: RegionalMaterialExtras, alphaMode?: string): boolean {
  const {
    ashfoxPane: pane,
    ashfoxWater: water,
    ashfoxArray: array,
    ashfoxBackingRoom: room,
    ashfoxEmissionOnly: emission,
    ashfoxRole: role,
  } = extras;
  const bindings = [pane, water, array, room, emission];
  if (bindings.filter((v) => v !== undefined).length > 1) return false;
  if (array !== undefined && array !== 'terrain' && array !== 'archetype') return false;
  if (pane !== undefined && (pane !== true || alphaMode !== 'BLEND')) return false;
  if (
    water !== undefined &&
    (!water || typeof water !== 'object' || Array.isArray(water) || alphaMode !== 'BLEND')
  )
    return false;
  if (role === undefined) return extras.ashfoxFlora === undefined && extras.ashfoxSss === undefined;
  if (bindings.some((v) => v !== undefined) && array !== 'archetype') return false;
  return (
    role === 'scatter_solid' ||
    ((role === 'leaf_block' || role === 'flora_ground') && alphaMode === 'MASK')
  );
}

/** What a layer of an array is beyond its pixels. */
export interface RegionalLayer extends SurfaceResponse {
  /** Crossed terrain only. Left, top and exclusive right in the 128-texel pattern. */
  readonly plantBounds?: readonly [number, number, number];
  /** How the cards of that pattern stand in their cell. Only and always beside the bounds. */
  readonly cards?: CardLayoutName;
  /** Rain wets it; false on leaves. */
  readonly wet: boolean;
  readonly snow: boolean;
  readonly triplanar: boolean;
  readonly variation: SurfaceVariation;
  readonly family: SurfaceFamily;
  readonly translucency?: number;
  /** Fraction of the array side occupied by one complete native pattern. */
  readonly patternScale?: number;
  /** Layer of the same array that frames this one, -1 for none. */
  readonly borderLayer: number;
  readonly connectClass: number;
  /** Porosity of ground and placed surfaces in [0, 1]. */
  readonly porosity: number;
  /** Metres of relief where `mr.a` is 1; 0 for a flat layer. */
  readonly reliefDepthM: number;
  /** A ground layer only: what it gives off. */
  readonly emissive?: {
    readonly rgb: RegionalPoint;
    readonly intensity: number;
  };
}

/** Complete, independently verified KTX2 files in shader layer order. */
export interface RegionalArraySlot {
  readonly files: readonly RegionalFileRef[];
  readonly bytes: number;
}

/** Each channel shares the same layer numbering, tile size and full mip chain. */
export interface RegionalTextureArray {
  /**
   * A power of two: the largest surface size in use. A smaller tile is repeated by whole texels
   * up to it, before the mips.
   */
  readonly tilePx: number;
  /** TEXCOORD_0 of a vertex times this counts blocks; a tile repeats once per block. */
  readonly uvScale: number;
  /** sRGB. Alpha cuts out, and every mip keeps the coverage of the full tile. */
  readonly base: RegionalArraySlot;
  /** r occlusion, g roughness, b metallic, a height. */
  readonly mr: RegionalArraySlot;
  /** Tangent space, a normal scale already applied. On the ground, `a` is the basin potential. */
  readonly normal: RegionalArraySlot;
  /** In the order of the array, at most 255. */
  readonly layers: readonly RegionalLayer[];
}

/** Index runs in one exterior GLB primitive. The final cluster may be short. */
export const REGIONAL_CLUSTER_INDICES = 48;
export interface RegionalClusterRun {
  readonly node: number;
  readonly primitive: number;
  readonly first: number;
  readonly count: number;
  /** Node whose motion from bind pose applies to this run. Absent at rest. */
  readonly driver?: number;
}

/** A layer repeats the original map to its edges, including every mip. */
export interface RegionalPropLayer {
  readonly page: number;
  readonly layer: number;
  readonly width: number;
  readonly height: number;
}

export interface RegionalPropPage extends Pick<
  RegionalTextureArray,
  'base' | 'mr' | 'normal' | 'tilePx'
> {
  readonly layers: number;
}

export interface RegionalBatch {
  readonly runs: readonly RegionalClusterRun[];
  /** Material order. Empty for surfaces already in the structure array. */
  readonly surfaces: readonly RegionalPropLayer[];
}

export interface RegionalArrays {
  readonly terrain: RegionalTextureArray;
  /** Absent in a world without buildings and trees. */
  readonly archetype?: RegionalTextureArray & {
    /**
     * Layers from here on give off: the `emissiveFactor` of the material times the base texel.
     * The number of layers where none does. Glowing and other faces of a building share one
     * material and one draw, so the array says which of them glow.
     */
    readonly glowFrom: number;
  };
}

/**
 * The textures of one material of a model, sampled with repeat. Its factors stay in the GLB and
 * apply as in glTF: `emissiveFactor` times the base texel is what it gives off. `mr` is packed
 * as in the arrays, `mr.r` occlusion at full strength; `normal` has any normal scale applied.
 */
export interface RegionalMaps {
  readonly base: RegionalFileRef;
  readonly mr?: RegionalFileRef;
  readonly normal?: RegionalFileRef;
}

/**
 * A lamp of a design, in blocks from the pivot. The light of a world is this moved by one
 * placement, and its id the placement id and this id.
 */
export interface RegionalLightMember {
  /** Local cell or qualified occurrence and anchor, scoped by placement when instantiated. */
  readonly id: string;
  /** Index in the selected archetype's targets. */
  readonly target: number;
}

/** Mesh, primitive, first element, element count in the delivered index buffer. */
export type EmitterRange = readonly [number, number, number, number];

export interface RegionalTarget {
  readonly key: string;
  readonly role: 'exterior' | 'interior';
  readonly fragment?: string;
  /** Only surfaces whose emission follows this source. */
  readonly faces: readonly EmitterRange[];
  /** Casters omitted from this source's own point shadow, including any declared cage. */
  readonly exclude: readonly EmitterRange[];
  /** Animated GLB node indices exclusive to this source. */
  readonly joints: readonly number[];
}

export interface RegionalLight {
  readonly members: readonly RegionalLightMember[];
  readonly id: string;
  readonly sourceKind: 'building' | 'poi';
  readonly appearance: WorldLightAppearance;
  readonly position: RegionalPoint;
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  readonly flicker?: number;
  readonly shadow?: boolean;
  /** The room of an indoor light: a light pool keeps it for a viewer inside. */
  readonly room?: string;
  readonly enclosure?: {
    readonly min: RegionalPoint;
    readonly max: RegionalPoint;
  };
}

/** Particles a design gives off, such as the smoke of a chimney. */
export interface RegionalEmitter {
  readonly preset: AmbientPresetId;
  readonly position: RegionalPoint;
  readonly radius?: number;
}

export interface RegionalDesign {
  readonly interior?: Pick<RegionalInterior, 'origin' | 'rooms'>;
  /** The fields of the actor design; `flightClearance` in half-block ticks for a flyer. */
  readonly behaviour?: {
    readonly actor: 'animal' | 'resident' | 'vehicle';
    readonly speed: number;
    readonly dwell?: number;
    readonly daylight?: boolean;
    readonly flightClearance?: number;
    readonly actions?: Readonly<Record<string, string>>;
  };
  readonly lights?: readonly RegionalLight[];
  readonly emitters?: readonly RegionalEmitter[];
}

/** A sound of the world: it plays where all of its conditions hold. */
export interface RegionalSoundRule {
  readonly name: string;
  /** A key of `presets`. */
  readonly preset: string;
  readonly gainScale: number;
  readonly rainBed: boolean;
  readonly nearWaterMeters?: number;
  readonly aboveMeters?: number;
  readonly belowMeters?: number;
  readonly stages?: readonly string[];
  readonly space?: 'inside' | 'outside';
}

/** Whether a sound plays for a listener: each condition that its rule writes holds. */
export const regionalSoundHolds = (
  { nearWaterMeters, aboveMeters, belowMeters, stages, space }: RegionalSoundRule,
  heard: {
    /** Metres to the nearest water surface that is shown. */
    readonly waterMeters: number;
    readonly metersAboveSea: number;
    readonly stage: string;
    /** Under a roof or under ground. */
    readonly inside: boolean;
  },
): boolean =>
  (nearWaterMeters === undefined || heard.waterMeters <= nearWaterMeters) &&
  (aboveMeters === undefined || heard.metersAboveSea >= aboveMeters) &&
  (belowMeters === undefined || heard.metersAboveSea < belowMeters) &&
  (stages === undefined || stages.includes(heard.stage)) &&
  (space === undefined || (space === 'inside') === heard.inside);

/**
 * A wet tile has one water primitive, with one material that names no body. `TEXCOORD_1` of a
 * vertex is `(heading, index / REGIONAL_WATER_BODY_SCALE)`. Heading is the current in turns
 * from +X toward +Z in (0, 1], or zero for no current. The index names its body in
 * `RegionalScene.water`, read as `floor(y * 255 + 0.5)` and taken flat: the vertices of a face
 * agree. A reader refuses an index outside the records by name. TEXCOORD_0.x gives contact
 * distance in 1/64 m for level water. Falling sheets use the pair for the vertical
 * texture coordinate in whole metres and residual 1/64 m. The other axis is world aligned.
 */
export const REGIONAL_WATER_BODY_SCALE = 255;
/** Fixed number of shader slots, shared by all connected owners. */
export const REGIONAL_WATER_BODY_CAPACITY = WATER_BODY_KINDS.length;

/** A water body of the world: its resolved look and the clock of its waves. */
export interface RegionalWater extends ResolvedWater {
  /** Factor on the time of the waves; absent means 1, and 0 leaves them still. */
  readonly waveClock?: number;
}

const REGIONAL_WATER_WIRE = {
  id: wireRequired('text'),
  kind: wireRequired('enum', WATER_BODY_KINDS),
  preset: wireRequired('text'),
  extinctionPerMeter: wireRequired('vec3'),
  shoreExtinctionPerMeter: wireRequired('vec3'),
  scatterAlbedo: wireRequired('vec3'),
  emission: wireRequired('vec3'),
  minSurfaceAlpha: wireRequired('nonneg'),
  ggxRoughness: wireRequired('nonneg'),
  toksvigDistMeters: wireRequired('nonneg'),
  toksvigRoughnessGain: wireRequired('nonneg'),
  refractionStrength: wireRequired('nonneg'),
  causticStrength: wireRequired('nonneg'),
  foamStyle: wireRequired('enum', WATER_FOAM_STYLES),
  foamStrength: wireRequired('nonneg'),
  foamBandWidthM: wireRequired('nonneg'),
  foamPersistenceS: wireRequired('nonneg'),
  waveLengthM: wireRequired('nonneg'),
  waveAmplitudeM: wireRequired('nonneg'),
  waveSteepness: wireRequired('nonneg'),
  rippleSlope: wireRequired('nonneg'),
  flowSpeedMps: wireRequired('nonneg'),
  clarity: wireRequired('nonneg'),
  godRayStrength: wireRequired('nonneg'),
  foamColor: wireRequired('vec3'),
  waveClock: wireOptional('nonneg'),
} satisfies Record<keyof RegionalWater, WireTable[string]>;

export interface RegionalQuality extends QualityGroups {
  readonly name: string;
  readonly bloom: BloomSettings;
  readonly policy: 'off' | 'warning' | 'error';
  readonly warnings: readonly string[];
}
const REGIONAL_SCENE_WIRE = {
  quality: wireRequired('record'),
  artDirection: wireRequired('record'),
  id: wireRequired('text'),
  atmosphere: wireRequired('record'),
  seaLevel: wireRequired('finite'),
  water: wireRequired('list'),
  previews: wireRequired('list'),
  start: wireRequired('record'),
  worldState: wireRequired('record'),
  soundscape: wireRequired('record'),
} satisfies Record<keyof RegionalScene, WireTable[string]>;

/** Validate the full scene before any tile can address its immutable body table. */
export function validateRegionalTimeline(scene: RegionalScene) {
  const { timeStages, defaultStage, life } = scene.worldState;
  readTimeline(timeStages, defaultStage);
  const ids = new Set(timeStages.map((k) => k.stage));
  const validate = (stages?: readonly string[]) => {
    if (
      stages !== undefined &&
      (!Array.isArray(stages) ||
        !stages.length ||
        stages.length > ids.size ||
        new Set(stages).size !== stages.length ||
        stages.some((id) => !ids.has(id)))
    )
      throw new Error('Expected unique references to declared time keys');
  };
  for (const effect of Object.values(life.ambientPresets)) validate(effect?.stages);
  const { presets, rules } = scene.soundscape;
  for (const { layers } of Object.values(presets)) {
    if (!layers.length || layers.length > 64) throw new Error('Invalid ambience layers');
    for (const layer of layers) validate(layer.stages);
  }
  let slots = 0;
  for (const rule of rules) {
    validate(rule.stages);
    if (
      !Object.hasOwn(presets, rule.preset) ||
      typeof rule.rainBed !== 'boolean' ||
      !Number.isFinite(rule.gainScale) ||
      rule.gainScale < 0
    )
      throw new Error('Invalid ambience rule ' + rule.name);
    for (const layer of presets[rule.preset]!.layers) {
      slots +=
        layer.stages && rule.stages
          ? layer.stages.filter((id) => rule.stages!.includes(id)).length
          : (layer.stages?.length ?? rule.stages?.length ?? ids.size);
      if (slots > 65536) throw new Error('Too many scheduled ambience layers');
    }
  }
}

export function readRegionalScene(bytes: Uint8Array): RegionalScene {
  const scene: RegionalScene = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const check = (input: unknown, wire: WireTable, name: string) => {
    const error = wireRecordError(input, wire, name, true);
    if (error) throw new Error(error);
  };
  check(scene, REGIONAL_SCENE_WIRE, 'regional scene');
  checkPlanet(scene.atmosphere.planet);
  const group = wireRequired('enum', QUALITY_NAMES);
  check(
    scene.quality,
    {
      name: wireRequired('text'),
      look: group,
      post: group,
      sampling: group,
      gi: group,
      bloom: wireRequired('record'),
      policy: wireRequired('enum', ['off', 'warning', 'error']),
      warnings: wireRequired('texts'),
    },
    'quality',
  );
  check(
    scene.quality.bloom,
    { onset: wireRequired('nonneg'), knee: wireRequired('nonneg'), energy: wireRequired('nonneg') },
    'quality.bloom',
  );
  if (Object.values(scene.quality.bloom).some((v) => v > 65504))
    fail('Bloom exceeds half float range');
  check(
    scene.worldState,
    {
      snowMaterial: wireRequired('index'),
      defaultStage: wireRequired('text'),
      timeStages: wireRequired('list'),
      weatherPresets: wireRequired('list'),
      life: wireRequired('record'),
    },
    'worldState',
  );
  if (scene.worldState.snowMaterial >= readArtDirectionContract(scene.artDirection).palette.length)
    fail('Unknown snow material');
  check(
    scene.start,
    {
      position: wireRequired('vec3'),
      target: wireRequired('vec3'),
      camera: wireRequired('record'),
    },
    'start',
  );
  check(
    scene.soundscape,
    {
      acoustics: wireRequired('record'),
      rules: wireRequired('list'),
      presets: wireRequired('record'),
    },
    'soundscape',
  );
  validateRegionalTimeline(scene);
  check(scene.worldState.life, { ambientPresets: wireRequired('record') }, 'life');
  for (const view of scene.previews)
    check(view, { name: wireRequired('text'), camera: wireRequired('record') }, 'preview');
  const ids = new Set<string>();
  if (scene.water.length > REGIONAL_WATER_BODY_CAPACITY)
    throw new Error('Too many regional water profiles');
  for (const body of scene.water) {
    check(body, REGIONAL_WATER_WIRE, 'water');
    if (
      !body.id.trim() ||
      !body.preset.trim() ||
      ids.has(body.id) ||
      [body.minSurfaceAlpha, body.ggxRoughness, body.clarity].some((v) => v > 1) ||
      Object.values(body)
        .flat()
        .some((v) => typeof v === 'number' && (v < 0 || !Number.isFinite(Math.fround(v))))
    )
      throw new Error('Invalid regional water body ' + body.id);
    ids.add(body.id);
  }
  return scene;
}

/** A named view of the world. */
export interface RegionalPreview {
  readonly name: string;
  readonly camera: ResolvedCamera;
}

/** The scene file of a generation: what holds for the whole world. */
export interface RegionalScene {
  readonly quality: RegionalQuality;
  readonly artDirection: ArtDirectionContract;
  readonly id: string;
  readonly atmosphere: WorldAtmosphereWire;
  /** Metres. */
  readonly seaLevel: number;
  /** One body per water kind the world can show; the vertices of the water name their own. */
  readonly water: readonly RegionalWater[];
  /** The named views of the world, each by its lens alone; a top map has no eye. */
  readonly previews: readonly RegionalPreview[];
  /**
   * Where a visitor starts, in blocks from the terrain centre, y up: the first authored
   * perspective view that states where it stands, else the first plaza from a street into it.
   */
  readonly start: {
    readonly position: RegionalPoint;
    readonly target: RegionalPoint;
    readonly camera: ResolvedCamera;
  };
  readonly worldState: {
    readonly snowMaterial: number;
    readonly defaultStage: WorldTimeStage;
    readonly timeStages: readonly LookTimeKey[];
    readonly weatherPresets: readonly { readonly preset: string }[];
    readonly life: { readonly ambientPresets: WorldAmbientPresetMap };
  };
  readonly soundscape: {
    readonly acoustics: RoomProgram;
    readonly rules: readonly RegionalSoundRule[];
    readonly presets: Readonly<Record<string, WorldAmbiencePresetWire>>;
  };
}

/** Metres from the box of a placement within which its inside loads, and past that it stays. */
export const REGIONAL_INTERIOR_LOAD_METERS = 72;
export const REGIONAL_INTERIOR_HYSTERESIS_METERS = 16;

/** Structure-local, in 1/16 block, +Y up and half-open. */
export type Box16 = readonly [number, number, number, number, number, number];

export interface RoomOpeningRecord {
  readonly id: string;
  readonly kind: 'door' | 'window' | 'arch' | 'bay_window' | 'arcade' | 'stair';
  readonly side: 'north' | 'south' | 'east' | 'west' | 'up';
  /** Unit direction from the room through the opening. */
  readonly outward: RegionalPoint;
  readonly rect: Box16;
  /** Area left after every blocker, in 1/256 square block. */
  readonly clearArea: number;
  /** Fraction of the depth from the room mouth to the reveal boundary, along outward. */
  readonly revealSplit: number;
  /** Room record id behind the opening, or `exterior`. */
  readonly beyond: string;
  readonly transmits: boolean;
  readonly blockers: readonly Box16[];
  /** Stair only. Empty portions of the destination slab and the flight's solids. */
  readonly recesses?: readonly Box16[];
  readonly treads?: readonly Box16[];
}

export interface StructureRoomRecord {
  /** `<structure>/<floor>/<room>` */
  readonly id: string;
  readonly acousticSpace: AmbienceAcousticSpace;
  readonly clear: Box16;
  readonly slab: { readonly box: Box16; readonly owner: string };
  readonly ceiling: readonly StructureRoomRecord['slab'][];
  readonly walls: readonly {
    readonly side: RegionalSide;
    readonly box: Box16;
    readonly neighbor: string;
  }[];
  readonly openings: readonly RoomOpeningRecord[];
  /** Solid blocks standing inside the clear volume. */
  readonly occluders: readonly Box16[];
  readonly adjacent: readonly string[];
  readonly emitters: readonly {
    readonly id: string;
    readonly defaultOn: boolean;
    readonly at: RegionalPoint;
  }[];
}

/** The shared room graph and contents of a building. */
export interface RegionalInterior {
  /** Grid zero in blocks from the pivot. Add each room coordinate divided by 16 before turning. */
  readonly origin: RegionalPoint;
  readonly rooms: readonly StructureRoomRecord[];
  /** Whether interior fragments are required. No shell and no props is intentionally empty. */
  readonly shell: boolean;
}

/** Half-open block bounds in the grid frame of interior.origin, including swept motion. */
export interface RegionalFragment {
  readonly id: string;
  readonly min: RegionalPoint;
  readonly max: RegionalPoint;
  readonly file: RegionalFileRef;
  readonly layers: readonly number[];
  /** Index of the detachable trim table in the voxel directory for editable near geometry. */
  readonly trim?: number;
}
export interface RegionalFragments {
  readonly exterior: readonly RegionalFragment[];
  readonly interior: readonly RegionalFragment[];
  readonly distant: readonly RegionalFragment[];
}

export interface RegionalArchetype extends RegionalDesign {
  readonly fragments?: RegionalFragments;
  readonly voxels?: RegionalVoxelDirectory;
  readonly targets?: readonly RegionalTarget[];
  readonly batch?: RegionalBatch;
  readonly id: string;
  /** Point of the files, in blocks of X and Z, that lands on the anchor of a placement. */
  readonly pivot: readonly [number, number];
  /** Box of `exterior.glb` in blocks from the pivot, Y from the height of a placement. */
  readonly bounds: { readonly min: RegionalPoint; readonly max: RegionalPoint };
  /** Spatial metadata and the files of non-structure models. */
  readonly files: readonly (RegionalFileRef & {
    readonly role: string;
    readonly layers?: readonly number[];
  })[];
  /** For a model that samples no array: entry `i` belongs to material `i` of `exterior.glb`. */
  readonly maps?: readonly RegionalMaps[];
  /** Its inside, loaded only near a placement. */
  readonly interior?: RegionalInterior;
  /** A variant of a block model: its collision boxes in cell sixteenths, the same in every pose. */
  readonly proxy?: { readonly block: string; readonly boxes: readonly Box16[] };
}

export interface RegionalFlight {
  readonly id: string;
  readonly archetype: number;
  readonly count: number;
  readonly home: { readonly x: number; readonly z: number };
  readonly radius: number;
  readonly reach: number;
  readonly altitude: number;
  readonly extent: { readonly down: number; readonly up: number };
}

export const spatialBuiltins = [
  'terrain',
  'bridge',
  'structure',
  'door',
  'model',
  'water',
  'trigger',
] as const;

export const validAuthoredLayer = (name: string) =>
  typeof name === 'string' &&
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
  !spatialBuiltins.some((builtin) => builtin === name);

export interface RegionalHeader {
  /** Sorted, unique names from all spatial.json files. Omitted when empty. */
  readonly authoredLayers?: readonly string[];
  readonly format: typeof REGIONAL_INDEX_FORMAT;
  /** Digest of the sources the world was built from. */
  readonly revision: string;
  readonly seed: number;
  readonly blockMeters: number;
  /** No tile goes below it. */
  readonly floorTick: number;
  readonly tileBlocks: number;
  /** Finest tiles of the authored world, upper bounds excluded. */
  readonly bounds: {
    readonly minTx: number;
    readonly minTz: number;
    readonly maxTx: number;
    readonly maxTz: number;
  };
  readonly rootLevel: number;
  /** At level `rootLevel`; a far plane reaches the farthest corner of them. */
  readonly roots: readonly (readonly [number, number])[];
  readonly scene: RegionalFileRef;
  readonly arrays: RegionalArrays;
  readonly propPages?: readonly RegionalPropPage[];
  readonly archetypes: readonly RegionalArchetype[];
  readonly flights: readonly RegionalFlight[];
}

/** Addresses use full blocks. The empty owner is terrain, measured from world zero.
 * Otherwise use the supporting lot's unturned grid from its lowest local corner.
 * Turn 1 maps +Z to +X. Never rotate these cells by the dependent's turn.
 * Retain a placement until every contact is known absent. An unloaded cell is unknown.
 * Sort by ASCII owner id then numeric X, Y, Z. A 300 by 300 foundation fits. */
export type RegionalContact = readonly [owner: string, x: number, y: number, z: number];
export type RegionalSupport =
  { mode: 'floating' } | { mode: 'contact'; cells: readonly RegionalContact[] };
const REGIONAL_CONTACT_LIMIT = 100000;

export function checkRegionalSupport(s: RegionalSupport) {
  if (s?.mode === 'floating' && Object.keys(s).length === 1) return;
  if (
    s?.mode !== 'contact' ||
    Object.keys(s).length !== 2 ||
    !Array.isArray(s.cells) ||
    !s.cells.length ||
    s.cells.length > REGIONAL_CONTACT_LIMIT
  )
    throw new Error('Invalid regional support');
  let previous: RegionalContact | undefined;
  for (const cell of s.cells) {
    if (
      !Array.isArray(cell) ||
      cell.length !== 4 ||
      typeof cell[0] !== 'string' ||
      (cell[0] !== '' && !cell[0].startsWith('lot:')) ||
      cell.slice(1).some((n) => !Number.isInteger(n) || n < -2147483648 || n > 2147483647)
    )
      throw new Error('Invalid support cell');
    const [owner, x, y, z] = cell;
    if (
      previous &&
      (owner < previous[0] ||
        (owner === previous[0] && (x - previous[1] || y - previous[2] || z - previous[3]) <= 0))
    )
      throw new Error('Unordered support cells');
    previous = [owner, x, y, z];
  }
}

/**
 * One placement in the `placements` section of a tile. The finest tile that owns it holds it, and so
 * does every parent above that tile, with the same id, archetype and transform, and no mesh holds
 * any of it: among the tiles shown exactly one has each placement, however far it reaches past the
 * square of that tile.
 */
export interface RegionalPlacement extends RegionalSpot {
  readonly support: RegionalSupport;
}
export interface RegionalSpot {
  readonly id: string;
  readonly archetype: number;
  /** Anchor in blocks; the centre of a cell or of a footprint. */
  readonly x: number;
  readonly z: number;
  readonly y: number;
  readonly turn: 0 | 1 | 2 | 3;
}

function regionalPrerequisites(
  p: RegionalPlacement,
  placements: ReadonlyMap<string, RegionalPlacement>,
  header: RegionalHeader,
) {
  const owners = new Set<string>();
  if (p.support.mode === 'floating') return owners;
  const { minTx, minTz, maxTx, maxTz } = header.bounds;
  for (const [owner, x, y, z] of p.support.cells) {
    if (!owner) {
      const tx = Math.floor(x / header.tileBlocks),
        tz = Math.floor(z / header.tileBlocks);
      if (
        tx < minTx ||
        tz < minTz ||
        tx >= maxTx ||
        tz >= maxTz ||
        y < Math.floor(header.floorTick / 2) ||
        y > 16383
      )
        throw new Error('Invalid terrain contact for ' + p.id);
      continue;
    }
    const site = placements.get(owner);
    const size = site && header.archetypes[site.archetype]?.voxels?.size;
    if (!size || Math.min(x, y, z) < 0 || x >= size[0] || y >= size[1] || z >= size[2])
      throw new Error('Unknown support for ' + p.id);
    owners.add(owner);
  }
  return owners;
}

/** Bind against the complete owner set once, before exposing a generation. */
export function regionalSupportOrder(
  placements: ReadonlyMap<string, RegionalPlacement>,
  header: RegionalHeader,
) {
  const after = new Map<string, Set<string>>();
  const waiting = new Map<string, number>();
  const ready: RegionalPlacement[] = [];
  for (const p of placements.values()) {
    const owners = regionalPrerequisites(p, placements, header);
    for (const owner of owners) {
      const children = after.get(owner) ?? new Set<string>();
      children.add(p.id);
      after.set(owner, children);
    }
    const count = owners.size;
    if (count) waiting.set(p.id, count);
    else ready.push(p);
  }
  for (const p of ready)
    for (const id of after.get(p.id) ?? []) {
      const n = waiting.get(id)! - 1;
      waiting.set(id, n);
      if (!n) ready.push(placements.get(id)!);
    }
  if (ready.length !== placements.size) throw new Error('Cyclic placement support');
  return ready;
}

/**
 * One kind of small plant of a finest tile, in its `decoration` section, to draw as one instanced
 * batch: cell `z * tileBlocks + x` of the tile, standing in the middle of it on its height.
 */
export interface RegionalDecoration {
  readonly archetype: number;
  readonly cells: readonly number[];
  /** Quarter turns, one per cell. */
  readonly turns: readonly number[];
}

/** The sides of a tile, in the order their closing walls end the ground's index list. */
export const REGIONAL_SIDES = ['east', 'west', 'south', 'north'] as const;

export type RegionalSide = (typeof REGIONAL_SIDES)[number];

/** A run of the index list of a primitive, counted in indices. */
export interface RegionalDrawRange {
  readonly first: number;
  readonly count: number;
}

export interface RegionalTileRecord {
  readonly voxels?: RegionalVoxelDirectory;
  readonly level: number;
  readonly x: number;
  readonly z: number;
  /** Bit `dz * 2 + dx` for each child that exists. */
  readonly children: number;
  /** Bit of each of the eight neighbours of the same level that the index holds, row by row. */
  readonly neighbours: number;
  readonly minTick: number;
  readonly maxTick: number;
  /**
   * How far the tile is estimated to stand off the finest tiles under it, in half-block ticks: the
   * drift its reductions of the columns accumulated, and at least the width of its columns. It
   * steers refinement only and bounds no geometry, visibility, culling, streaming or collision;
   * those take what the meshes and the placed models cover.
   */
  readonly errorTicks: number;
  /** Maximum way edge displacement from the plan in blocks. -1 requires finer coverage. */
  readonly wayEdgeErrorBlocks: number;
  /** Water levels in the tile, ascending. */
  readonly water: readonly number[];
  readonly triangles: number;
  readonly terrainLayers?: readonly number[];
  /**
   * Number of bridge indices immediately before the closing walls on a finest tile.
   */
  readonly deckIndices: number;
  /**
   * The closing walls of the ground primitive: on the border of a finest tile, what stands behind
   * the neighbour's column. A side is drawn only while its neighbour is not shown at the same
   * level. The four runs end the index list in the order of `REGIONAL_SIDES`; all before them is
   * always drawn. A parent does not know what is past its border and has none.
   */
  readonly closing: Readonly<Record<RegionalSide, RegionalDrawRange>>;
  readonly placements: number;
  readonly pack: RegionalFileRef;
  readonly sections: Readonly<Record<string, RegionalRange>>;
}

export interface RegionalEnd {
  readonly tiles: number;
}

const fail = (message: string): never => {
  throw new Error(`Regional index: ${message}`);
};

const HEADER_WIRE: WireTable = {
  format: wireRequired('const', REGIONAL_INDEX_FORMAT),
  revision: wireRequired('text'),
  seed: wireRequired('finite'),
  blockMeters: wireRequired('positive'),
  floorTick: wireRequired('finite'),
  tileBlocks: wireRequired('count'),
  bounds: wireRequired('record'),
  rootLevel: wireRequired('index'),
  authoredLayers: wireOptional('list'),
  roots: wireRequired('list'),
  scene: wireRequired('record'),
  arrays: wireRequired('record'),
  propPages: wireOptional('list'),
  archetypes: wireRequired('list'),
  flights: wireRequired('list'),
};

const TILE_WIRE: WireTable = {
  voxels: wireOptional('record'),
  level: wireRequired('index'),
  x: wireRequired('finite'),
  z: wireRequired('finite'),
  children: wireRequired('index'),
  neighbours: wireRequired('index'),
  minTick: wireRequired('finite'),
  maxTick: wireRequired('finite'),
  errorTicks: wireRequired('index'),
  wayEdgeErrorBlocks: wireRequired('finite'),
  water: wireRequired('list'),
  triangles: wireRequired('index'),
  terrainLayers: wireOptional('list'),
  deckIndices: wireRequired('index'),
  closing: wireRequired('record'),
  placements: wireRequired('index'),
  pack: wireRequired('record'),
  sections: wireRequired('record'),
};

const FILE_WIRE: WireTable = {
  path: wireRequired('text'),
  bytes: wireRequired('index'),
  sha256: wireRequired('text'),
  parts: wireOptional('list'),
};

const LAYER_WIRE: WireTable = {
  plantBounds: wireOptional('vec3'),
  cards: wireOptional('enum', CARD_LAYOUT_NAMES),
  wet: wireRequired('flag'),
  snow: wireRequired('flag'),
  triplanar: wireRequired('flag'),
  variation: wireRequired('enum', Object.keys(SURFACE_VARIATION_MASK)),
  family: wireRequired('record'),
  translucency: wireOptional('nonneg'),
  patternScale: wireOptional('nonneg'),
  borderLayer: wireRequired('finite'),
  connectClass: wireRequired('index'),
  porosity: wireRequired('nonneg'),
  reliefSteps: wireRequired('nonneg'),
  reliefFadeStartM: wireRequired('nonneg'),
  reliefFadeEndM: wireRequired('nonneg'),
  patchScaleM: wireRequired('nonneg'),
  fillThreshold: wireRequired('nonneg'),
  wetDarkening: wireRequired('nonneg'),
  wetRoughnessFloor: wireRequired('nonneg'),
  wallCoating: wireRequired('nonneg'),

  reliefDepthM: wireRequired('nonneg'),
  emissive: wireOptional('record'),
};

const EMISSIVE_WIRE: WireTable = {
  rgb: wireRequired('vec3'),
  intensity: wireRequired('nonneg'),
};

const SLOT_WIRE = {
  base: wireRequired('record'),
  mr: wireRequired('record'),
  normal: wireRequired('record'),
};

const PAGE_WIRE = { ...SLOT_WIRE, tilePx: wireRequired('count'), layers: wireRequired('count') };

const ARRAY_WIRE: WireTable = {
  tilePx: PAGE_WIRE.tilePx,
  uvScale: wireRequired('positive'),
  ...SLOT_WIRE,
  layers: wireRequired('list'),
};

const DRAW_WIRE: WireTable = {
  first: wireRequired('index'),
  count: wireRequired('index'),
};

const END_WIRE: WireTable = { tiles: wireRequired('count') };

const checked = <T>(value: unknown, wire: WireTable, label: string, closed = true): T => {
  const error = wireRecordError(value, wire, label, closed);
  if (error !== null) fail(error);
  return value as T;
};

/** A path inside the generation of the index. */
const checkFile = (value: unknown, label: string, closed = true): RegionalFileRef => {
  const file = checked<RegionalFileRef>(value, FILE_WIRE, label, closed);
  const parts = file.path.split('/');
  if (parts.some((part) => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) {
    fail(`${label} leaves its generation: ${file.path}`);
  }
  if (file.parts?.some((digest) => typeof digest !== 'string')) fail(`${label}.parts is no digest`);
  return file;
};

const regionalTextureSlots = ({ base, mr, normal }: RegionalTextureArray | RegionalPropPage) => [
  base,
  mr,
  normal,
];

const checkSlots = (array: RegionalTextureArray | RegionalPropPage, label: string) => {
  const count = typeof array.layers === 'number' ? array.layers : array.layers.length;
  for (const slot of regionalTextureSlots(array)) {
    checked(slot, { files: wireRequired('list'), bytes: wireRequired('count') }, label);
    let size = 0;
    for (const file of slot.files) {
      if (
        !file ||
        !isWireWhole(file.bytes, 1) ||
        !/^sha256:[0-9a-f]{64}$/.test(file.sha256) ||
        file.path !== 'textures/' + file.sha256.slice(7) + '.ktx2'
      )
        fail(label + ' has an invalid layer address');
      if (file.parts !== undefined || Object.keys(file).length !== 3) checkFile(file, label);
      size += file.bytes;
    }
    if (!count || slot.files.length !== count || size !== slot.bytes)
      fail(label + ' has inconsistent layer files');
  }
};

const checkCards = (
  { cards, plantBounds }: Pick<RegionalLayer, 'cards' | 'plantBounds'>,
  glows: boolean,
  name: string,
): void => {
  if (!cards !== !plantBounds) fail(name + ' needs bounds and cards together');
  if (!plantBounds) return;
  const [left, top, right] = plantBounds;
  if (
    glows ||
    !plantBounds.every(Number.isInteger) ||
    left < 0 ||
    left >= right ||
    right > 128 ||
    top < 0 ||
    top >= 128
  )
    fail(name + ' invalid crossed bounds');
};

const checkArray = (value: unknown, extra: WireTable, label: string): void => {
  const array = checked<RegionalTextureArray>(value, { ...ARRAY_WIRE, ...extra }, label);
  checkSlots(array, label);
  if ((array.tilePx & (array.tilePx - 1)) !== 0) fail(`${label}.tilePx is no power of two`);
  if (array.layers.length > 255) fail(`${label} has more than 255 layers`);
  const families = new Set<string>();
  array.layers.forEach((value, at) => {
    const name = `${label} layer ${at}`;
    const { family, borderLayer, emissive, translucency, patternScale } = checked<RegionalLayer>(
      value,
      LAYER_WIRE,
      name,
    );
    checkCards(value, 'glowFrom' in extra, name);
    if (!isSurfaceFamily(family)) fail(name + ' invalid material family');
    if (families.add(surfaceFamilyKey(family)).size > MAX_SURFACE_FAMILIES)
      fail(label + ' too many material families');
    if (
      patternScale !== undefined &&
      (!(patternScale * array.tilePx >= 1 && patternScale <= 1) ||
        !Number.isInteger(Math.log2(patternScale)))
    )
      fail(`${name}.patternScale is not a whole power-of-two repeat`);
    if (translucency !== undefined && translucency > 1) fail(`${name}.translucency exceeds one`);
    if (!Number.isInteger(borderLayer) || borderLayer < -1 || borderLayer >= array.layers.length)
      fail(`${name}.borderLayer names no layer`);
    if (emissive) checked(emissive, EMISSIVE_WIRE, `${name}.emissive`);
  });
};

const KTX2_MAGIC = 'ab4b5458203230bb0d0a1a0a';

/**
 * A file of an array against its record. A runtime runs this once per file, after the digest and
 * before the upload.
 */
export const checkRegionalArrayFile = (
  bytes: Uint8Array,
  { tilePx }: Pick<RegionalTextureArray, 'tilePx'>,
  label: string,
): void => {
  const magic = Array.from(bytes.subarray(0, 12), (byte) => byte.toString(16).padStart(2, '0'));
  if (bytes.length < 48 || magic.join('') !== KTX2_MAGIC) fail(`${label} is no KTX2 file`);
  const header = new DataView(bytes.buffer, bytes.byteOffset, 48);
  const word = (at: number) => header.getUint32(at, true);
  // Width, height, layer count and level count of the KTX2 header.
  if (
    word(20) !== tilePx ||
    word(24) !== tilePx ||
    word(32) > 1 ||
    word(40) !== Math.log2(tilePx) + 1
  ) {
    fail(`${label} does not fit one layer of ${tilePx} texels with full mips`);
  }
};

const directions = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
};

const validBox = (box: Box16) =>
  Array.isArray(box) &&
  box.length === 6 &&
  box.every((v, i) => Number.isSafeInteger(v) && (i >= 3 || v < box[i + 3]!));

const containsFootprint = (a: Box16, b: Box16) =>
  a[0] <= b[0] && a[2] <= b[2] && b[3] <= a[3] && b[5] <= a[5];

const overlapsBox = (a: Box16, b: Box16) =>
  a[0] < b[3] && a[3] > b[0] && a[1] < b[4] && a[4] > b[1] && a[2] < b[5] && a[5] > b[2];

// Bound work per room, including the pairwise disjointness check. Each
// recess has a surviving tread below it in the same destination cell.
const checkFlight = (
  op: RoomOpeningRecord,
  room: StructureRoomRecord,
  upper: StructureRoomRecord,
  seen: Box16[],
  label: string,
) => {
  const { treads, recesses, rect } = op;
  const invalid = () => fail(`${label} invalid stair geometry ${op.id}`);
  if (
    !treads ||
    !recesses ||
    seen.length + treads.length + recesses.length > 1024 ||
    !containsFootprint(room.slab.box, rect) ||
    !containsFootprint(upper.slab.box, rect) ||
    upper.slab.box[4] !== rect[4] ||
    upper.clear[1] !== rect[4]
  )
    return invalid();
  for (const group of [treads, recesses]) {
    for (const b of group) {
      if (
        !validBox(b) ||
        b.some((n) => n < 0 || n > 96 * 16) ||
        !containsFootprint(room.slab.box, b) ||
        b[1] < room.clear[1] ||
        b[4] > rect[4] ||
        (group === recesses &&
          (b[1] < rect[1] ||
            !treads.some((a) => a[1] >= rect[1] && a[4] <= b[1] && containsFootprint(a, b)))) ||
        (b[4] > rect[1] && !containsFootprint(upper.slab.box, b)) ||
        (overlapsBox(rect, b) && !op.blockers.some((a) => containsFootprint(a, b))) ||
        seen.some((a) => overlapsBox(a, b))
      )
        invalid();
      seen.push(b);
    }
  }
};

const validRoofCut = (room: StructureRoomRecord, op: RoomOpeningRecord) => {
  const [x, y, z, u, v, w] = op.rect;
  const [left, , front, right, top, back] = room.clear;
  return (
    x >= left &&
    z >= front &&
    u <= right &&
    w <= back &&
    y === top &&
    u - x === 16 &&
    v - y === 16 &&
    w - z === 16 &&
    op.clearArea === 256 &&
    !op.blockers.length
  );
};

const checkOpening = (
  op: RoomOpeningRecord,
  label: string,
  room: StructureRoomRecord,
  rooms: ReadonlyMap<string, StructureRoomRecord>,
  flight: Box16[],
  live: boolean,
) => {
  checked(
    op,
    {
      id: wireRequired('text'),
      kind: wireRequired('enum', ['stair', 'door', 'window', 'arch', 'arcade', 'bay_window']),
      side: wireRequired('enum', Object.keys(directions)),
      rect: wireRequired('list'),
      outward: wireRequired('vec3'),
      beyond: wireRequired('text'),
      transmits: wireRequired('flag'),
      blockers: wireRequired('list'),
      treads: wireOptional('list'),
      recesses: wireOptional('list'),
      clearArea: wireRequired('index'),
      revealSplit: wireRequired('finite'),
    },
    label,
  );
  if (
    !validBox(op.rect) ||
    op.revealSplit < 0 ||
    op.revealSplit > 1 ||
    (op.beyond !== 'exterior' && op.revealSplit !== 0.5) ||
    !op.blockers.every(validBox) ||
    op.outward.some((v, i) => directions[op.side][i] !== v)
  )
    fail(`${label} invalid aperture ${op.id}`);
  const [x, y, z, u, v, w] = op.rect;
  const roof = live && op.kind === 'arch' && op.beyond === 'exterior' && op.side === 'up';
  if (roof && !validRoofCut(room, op)) fail(label + ' invalid roof cut');
  const area = ((u - x) * (v - y) * (w - z)) / 16;
  if (
    op.clearArea > area ||
    op.transmits !== op.clearArea > 0 ||
    (op.side === 'up') !== (op.kind === 'stair' || roof)
  )
    fail(`${label} invalid clear area for ${op.id}`);
  if (op.kind !== 'stair') {
    if (op.recesses || op.treads) fail(`${label} unexpected stair geometry ${op.id}`);
    return;
  }
  const upper = rooms.get(op.beyond);
  if (
    !upper ||
    !room.adjacent.includes(upper.id) ||
    !upper.adjacent.includes(room.id) ||
    y !== room.clear[4] ||
    y !== upper.slab.box[1] ||
    v - y !== 16 ||
    !op.transmits ||
    op.clearArea + op.blockers.length * 256 !== area
  )
    fail(`${label} invalid stair ${op.id}`);
  checkFlight(op, room, upper!, flight, label);
};

const SURFACE_WIRE = { box: wireRequired('list'), owner: wireRequired('text') };
const WALL_WIRE = {
  box: wireRequired('list'),
  neighbor: wireRequired('text'),
  side: wireRequired('enum', REGIONAL_SIDES),
};

const checkRoomShape = (room: StructureRoomRecord, label: string) => {
  checked(
    room,
    {
      id: wireRequired('text'),
      acousticSpace: wireRequired('text'),
      clear: wireRequired('list'),
      slab: wireRequired('record'),
      ceiling: wireRequired('list'),
      walls: wireRequired('list'),
      openings: wireRequired('list'),
      occluders: wireRequired('list'),
      adjacent: wireRequired('texts'),
      emitters: wireRequired('list'),
    },
    label,
  );
  checked(room.slab, SURFACE_WIRE, `${label}.slab`);
  if (room.slab.owner !== room.id || !validBox(room.slab.box))
    fail(`${label}.slab invalid boundary`);
};

const checkRoom = (
  room: StructureRoomRecord,
  ids: ReadonlyMap<string, StructureRoomRecord>,
  label: string,
  live: boolean,
) => {
  const known = (id: string) => id === 'exterior' || ids.has(id);
  for (const [i, surface] of room.ceiling.entries()) {
    const path = `${label}.ceiling[${i}]`;
    checked(surface, SURFACE_WIRE, path);
    if (!ids.has(surface.owner) || !validBox(surface.box)) fail(`${path} invalid boundary`);
  }
  for (const [i, wall] of room.walls.entries()) {
    const path = `${label}.walls[${i}]`;
    checked(wall, WALL_WIRE, path);
    if (!known(wall.neighbor) || !validBox(wall.box)) fail(`${path} invalid boundary`);
  }
  if (
    !validBox(room.clear) ||
    !room.occluders.every(validBox) ||
    !room.adjacent.every((id) => ids.has(id))
  )
    fail(`${label} invalid boundary`);
  const seen = new Set<string>();
  const flight: Box16[] = [];
  for (const op of room.openings) {
    checkOpening(op, label, room, ids, flight, live);
    if (!known(op.beyond) || op.beyond === room.id || seen.has(op.id))
      fail(`${label} invalid link ${op.id}`);
    seen.add(op.id);
  }
};

const emitterMatches = (
  lamp: RegionalLight,
  room: string,
  at: RegionalPoint,
  origin: RegionalPoint,
) =>
  lamp.room === room &&
  at.every((v, i) => Math.abs((lamp.position[i]! - origin[i]!) * 16 - v) <= 0.5);

const checkInterior = (
  { id, interior, fragments, lights = [] }: RegionalArchetype,
  live: boolean,
) => {
  if (interior !== undefined)
    checked(
      interior,
      {
        shell: wireRequired('flag'),
        origin: wireRequired('vec3'),
        rooms: wireRequired('list'),
      },
      `${id}.interior`,
    );
  if (Boolean(fragments?.interior.length) !== Boolean(interior?.shell))
    fail(`${id} invalid interior fragment binding`);
  const rooms = interior?.rooms ?? [];
  const ids = new Map<string, StructureRoomRecord>();
  for (const [i, room] of rooms.entries()) {
    checkRoomShape(room, `${id}.interior.rooms[${i}]`);
    ids.set(room.id, room);
  }
  if (ids.size !== rooms.length) fail(`${id} duplicate room`);
  const lamps = new Map(lights.map((l) => [l.id, l]));
  if (lamps.size !== lights.length) fail(`${id} duplicate lamp`);
  for (const lamp of lights) {
    if ((lamp.enclosure && !lamp.room) || (lamp.room !== undefined && !ids.has(lamp.room)))
      fail(`${id} invalid room of lamp ${lamp.id}`);
  }
  const seen = new Set<string>();
  for (const [i, room] of rooms.entries()) {
    const label = `${id}.interior.rooms[${i}]`;
    checkRoom(room, ids, label, live);
    for (const emitter of room.emitters) {
      checked(
        emitter,
        {
          id: wireRequired('text'),
          at: wireRequired('vec3'),
          defaultOn: wireRequired('flag'),
        },
        label,
      );
      const lamp = lamps.get(emitter.id);
      if (
        seen.has(emitter.id) ||
        !lamp ||
        !emitterMatches(lamp, room.id, emitter.at, interior!.origin)
      )
        fail(`${label} stale emitter ${emitter.id}`);
      seen.add(emitter.id);
    }
  }
};

const checkPage = (page: RegionalPropPage): void => {
  checked(page, PAGE_WIRE, 'prop page');
  checkSlots(page, 'prop page');
  if (page.tilePx & (page.tilePx - 1) || page.layers > 255) fail('invalid prop page size');
};

const checkBatch = (batch: RegionalBatch, pages: readonly RegionalPropPage[]): void => {
  checked(batch, { runs: wireRequired('list'), surfaces: wireRequired('list') }, 'prop batch');
  if (!batch.runs.length) fail('empty prop batch');
  for (const run of batch.runs) {
    checked(
      run,
      {
        ...DRAW_WIRE,
        node: wireRequired('index'),
        primitive: wireRequired('index'),
        driver: wireOptional('index'),
      },
      'prop run',
    );
    if (run.first % 3 || run.count % 3) fail('prop run divides a triangle');
  }
  for (const surface of batch.surfaces) {
    checked(
      surface,
      {
        page: wireRequired('index'),
        layer: wireRequired('index'),
        width: wireRequired('count'),
        height: wireRequired('count'),
      },
      'prop surface',
    );
    const page = pages[surface.page];
    if (
      !page ||
      surface.layer >= page.layers ||
      page.tilePx % surface.width ||
      page.tilePx % surface.height
    )
      fail('prop surface does not fit its page');
  }
};

const validIndex = (i: number) => Number.isInteger(i) && i >= 0 && i <= 0xffffffff;

const checkRanges = (
  id: string,
  target: RegionalTarget,
  owned: Map<string, [number, number, string][]>,
) => {
  const { role, key } = target;
  for (const ranges of [target.faces, target.exclude]) {
    let previous: EmitterRange | undefined;
    for (const range of ranges) {
      if (!Array.isArray(range) || range.length !== 4 || !range.every(validIndex))
        fail(id + ' invalid element range');
      const [mesh, primitive, start, count] = range;
      if (!count || start % 3 || count % 3 || !validIndex(start + count))
        fail(id + ' invalid triangle range');
      if (
        previous &&
        (mesh < previous[0] ||
          (mesh === previous[0] &&
            (primitive < previous[1] ||
              (primitive === previous[1] && start < previous[2] + previous[3]))))
      )
        fail(id + ' unordered element ranges');
      previous = range;
      const ref = [target.fragment ?? role, mesh, primitive].join('/');
      const bucket = owned.get(ref) ?? [];
      bucket.push([start, start + count, key]);
      owned.set(ref, bucket);
    }
  }
};

const ownsGeometry = (
  kind: RegionalArchetype,
  { role, fragment }: Pick<RegionalTarget, 'role' | 'fragment'>,
) =>
  kind.fragments
    ? kind.fragments[role].some((f) => f.id === fragment)
    : fragment === undefined && kind.files.some((f) => f.role === role + '.glb');

const checkTargets = (kind: RegionalArchetype) => {
  const { id, targets = [] } = kind;
  if (!Array.isArray(targets)) fail(id + ' invalid targets');
  const keys = new Set<string>();
  const joints = new Set<string>();
  const owned = new Map<string, [number, number, string][]>();
  for (const target of targets) {
    checked(
      target,
      {
        key: wireRequired('text'),
        role: wireRequired('enum', ['exterior', 'interior']),
        fragment: wireOptional('text'),
        faces: wireRequired('list'),
        exclude: wireRequired('list'),
        joints: wireRequired('list'),
      },
      id,
    );
    const { role, key } = target;
    if (keys.has(key) || !ownsGeometry(kind, target)) fail(id + ' invalid target ' + key);
    keys.add(key);
    for (const joint of target.joints) {
      const ref = [target.fragment ?? role, joint].join('/');
      if (!validIndex(joint) || joints.has(ref)) fail(id + ' invalid driven joint');
      joints.add(ref);
    }
    checkRanges(id, target, owned);
  }
  for (const ranges of owned.values()) {
    let end = 0,
      owner = '';
    for (const [start, stop, key] of ranges.sort((a, b) => a[0] - b[0])) {
      if (start < end && owner !== key) fail(id + ' overlapping targets');
      end = Math.max(end, stop);
      owner = key;
    }
  }
};

const checkMembers = (kind: RegionalArchetype) => {
  const seen = new Set<string>();
  const switches = new Set(kind.interior?.rooms.flatMap((room) => room.emitters.map((e) => e.id)));
  for (const lamp of kind.lights ?? []) {
    checked(
      lamp,
      {
        id: wireRequired('text'),
        members: wireRequired('list'),
        sourceKind: wireRequired('enum', ['building', 'poi']),
        appearance: wireRequired('record'),
        position: wireRequired('vec3'),
        color: wireRequired('text'),
        radius: wireRequired('positive'),
        intensity: wireRequired('positive'),
        flicker: wireOptional('nonneg'),
        shadow: wireOptional('flag'),
        room: wireOptional('text'),
        enclosure: wireOptional('record'),
      },
      kind.id,
    );
    if (!isLightAppearance(lamp.appearance)) fail(kind.id + ' invalid light appearance');
    let last = '';
    for (const member of lamp.members) {
      checked(
        member,
        {
          id: wireRequired('text'),
          target: wireRequired('index'),
        },
        kind.id,
      );
      const { id } = member;
      if (
        id !== kind.targets?.[member.target]?.key ||
        id <= last ||
        seen.has(id) ||
        (switches.has(id) && lamp.members.length !== 1)
      )
        fail(kind.id + ' invalid light member ' + id);
      seen.add(id);
      last = id;
    }
    if (lamp.members[0]?.id !== lamp.id) fail(kind.id + ' invalid light lead');
  }
};

const openingClearArea = (rect: Box16, u: 0 | 2, blockers: Box16[]) => {
  // Integrate the union of vertical intervals on each strip. Static blockers may lie
  // on either face of the wall, and several moving leaves may cover the same strip.
  const edges = [
    ...new Set([rect[u], rect[u + 3]!, ...blockers.flatMap((b) => [b[u], b[u + 3]!])]),
  ].sort((a, b) => a - b);
  let clearArea = 0;
  const ordered = blockers.slice().sort((a, b) => a[1] - b[1]);
  for (let i = 1; i < edges.length; i++) {
    const x = edges[i - 1]!,
      end = edges[i]!;
    if (x < rect[u] || end > rect[u + 3]!) continue;
    let y = rect[1];
    for (const b of ordered) {
      if (b[u] > x || b[u + 3]! < end) continue;
      clearArea += (end - x) * Math.max(0, Math.min(b[1], rect[4]) - y);
      y = Math.max(y, b[4]);
    }
    clearArea += (end - x) * Math.max(0, rect[4] - y);
  }
  return clearArea;
};

export function effectiveOpening(
  opening: RoomOpeningRecord,
  boxes: readonly Box16[],
): RoomOpeningRecord {
  const { rect } = opening;
  if (opening.kind !== 'door') return opening;
  const u = opening.outward[0] ? 2 : 0;
  const blockers = [...opening.blockers];
  for (const box of boxes) {
    if (
      box[0] < rect[3] &&
      box[3] > rect[0] &&
      box[1] < rect[4] &&
      box[4] > rect[1] &&
      box[2] < rect[5] &&
      box[5] > rect[2]
    )
      blockers.push(box);
  }
  if (blockers.length === opening.blockers.length) return opening;
  const clearArea = openingClearArea(rect, u, blockers);
  return { ...opening, blockers, clearArea, transmits: clearArea > 0 };
}

interface TargetDocument {
  readonly meshes?: readonly {
    primitives: readonly { indices?: number; mode?: number }[];
  }[];
  readonly accessors?: readonly { count: number }[];
  readonly nodes?: readonly {
    mesh?: number;
    extras?: unknown;
    skin?: number;
    children?: readonly number[];
  }[];
  readonly skins?: readonly { joints: readonly number[] }[];
  readonly animations?: readonly {
    channels: readonly {
      target: { node?: number; path: string };
      sampler: number;
    }[];
    samplers: readonly { input: number; output: number }[];
  }[];
}

const nodeParents = (nodes: NonNullable<TargetDocument['nodes']>) => {
  const parents = new Map<number, number>();
  for (const [index, node] of nodes.entries()) {
    for (const child of node.children ?? []) {
      if (!nodes[child] || parents.has(child)) return;
      parents.set(child, index);
    }
  }
  return parents;
};

// A skin lists weighted bones only. Follow their unique parent chains to the animated drivers.
const skinDrivers = (doc: TargetDocument, target: RegionalTarget) => {
  const nodes = doc.nodes ?? [];
  const parents = nodeParents(nodes);
  if (!parents) return;
  const meshes = new Set([...target.faces, ...target.exclude].map(([mesh]) => mesh));
  const drivers = new Set<number>();
  for (const { mesh, skin } of nodes) {
    if (mesh === undefined || !meshes.has(mesh) || skin === undefined) continue;
    for (const bone of doc.skins?.[skin]?.joints ?? []) {
      const path = new Set<number>();
      for (let i: number | undefined = bone; i !== undefined; i = parents.get(i)) {
        if (!nodes[i] || path.has(i)) return;
        if (drivers.has(i)) break;
        path.add(i);
        drivers.add(i);
      }
    }
  }
  return drivers;
};

const animated = (doc: TargetDocument, joint: number) =>
  doc.animations?.some(({ channels, samplers }) =>
    channels.some(({ target, sampler }) => {
      const track = samplers?.[sampler];
      return (
        target.node === joint &&
        ['translation', 'rotation', 'scale'].includes(target.path) &&
        track &&
        doc.accessors?.[track.input] &&
        doc.accessors?.[track.output]
      );
    }),
  );

/** Resolve only against the delivered GLB of this role, before any mesh is exposed. */
export const checkRegionalGeometry = (
  kind: Pick<RegionalArchetype, 'id' | 'targets'>,
  inside: boolean,
  doc: TargetDocument,
  fragment?: string,
) => {
  const role = inside ? 'interior' : 'exterior';
  for (const t of kind.targets ?? []) {
    if (t.role !== role || t.fragment !== fragment) continue;
    for (const [mesh, primitive, start, count] of [...t.faces, ...t.exclude]) {
      const part = doc.meshes?.[mesh]?.primitives[primitive];
      if (
        part?.indices === undefined ||
        (part.mode ?? 4) !== 4 ||
        start + count > (doc.accessors?.[part.indices]?.count ?? 0)
      )
        fail(kind.id + ' invalid emitter geometry ' + t.key);
    }
    if (!t.joints.length) continue;
    const drivers = skinDrivers(doc, t);
    for (const joint of t.joints)
      if (!drivers?.has(joint) || !animated(doc, joint))
        fail(kind.id + ' invalid emitter joint ' + t.key);
  }
};

const checkFragmentFile = (file: RegionalFileRef, id: string) => {
  checkFile(file, id);
  const digest = (s: string) => /^sha256:[0-9a-f]{64}$/.test(s);
  if (
    !digest(file.sha256) ||
    !file.bytes ||
    file.bytes > WORLD_DELIVERY_MAX_FILE_BYTES ||
    (file.parts && (file.parts.length < 2 || !file.parts.every(digest)))
  )
    fail(id + ' invalid fragment file');
};

const checkFragment = (
  f: RegionalFragment,
  role: string,
  ranges: number | undefined,
  layers: number,
) => {
  checked(
    f,
    {
      id: wireRequired('text'),
      min: wireRequired('vec3'),
      max: wireRequired('vec3'),
      file: wireRequired('record'),
      layers: wireRequired('list'),
      trim: wireOptional('index'),
    },
    role,
  );
  const address = f.id.split('/').slice(1).map(Number);
  if (
    address.length !== 3 ||
    f.id !== [role, ...address].join('/') ||
    !address.every((n, i) => Number.isInteger(n) && f.min[i]! <= n * 16 && n * 16 < f.max[i]!) ||
    ![...f.min, ...f.max].every((n) => (n | 0) === n && n % 16 === 0)
  )
    fail(f.id + ' invalid fragment bounds');
  if (
    new Set(f.layers).size !== f.layers.length ||
    f.layers.some((i) => !validIndex(i) || i >= layers)
  )
    fail(f.id + ' invalid fragment layers');
  if (ranges === undefined ? f.trim !== undefined : f.trim === undefined || f.trim >= ranges)
    fail(f.id + ' invalid fragment trim');
  checkFragmentFile(f.file, f.id);
};

const checkFragments = (kind: RegionalArchetype, layers: number) => {
  const { id, fragments, voxels, interior, files } = kind;
  if (!fragments) {
    if (voxels || interior) fail(id + ' missing structure fragments');
    return;
  }
  checked(
    fragments,
    {
      exterior: wireRequired('list'),
      interior: wireRequired('list'),
      distant: wireRequired('list'),
    },
    id,
  );
  if (
    !interior ||
    files.some((f) => f.role !== 'spatial.json') ||
    !fragments.exterior.length ||
    fragments.distant.length !== 1
  )
    fail(id + ' invalid structure geometry');
  const ids = new Set<string>();
  const ranges = voxels?.packs.reduce((n, p) => n + p.ranges.length, 0);
  for (const role of ['exterior', 'interior', 'distant'] as const)
    for (const f of fragments[role]) {
      checkFragment(f, role, role === 'distant' ? undefined : ranges, layers);
      if (ids.has(f.id)) fail(id + ' duplicate fragment ' + f.id);
      ids.add(f.id);
    }
};

// Stored headers keep the authored opening rules. A live replacement may
// additionally have a checked single-cell cut through the room ceiling.
export function checkRegionalDesign(
  header: RegionalHeader,
  archetype: RegionalArchetype,
  live: boolean,
) {
  if (archetype.voxels) checkBrickPacks(archetype.voxels);
  checkFragments(archetype, header.arrays.archetype?.layers.length ?? 0);
  if (archetype.batch) checkBatch(archetype.batch, header.propPages ?? []);
  for (const file of archetype.files) checkFile(file, archetype.id, false);
  checkInterior(archetype, live);
  checkTargets(archetype);
  for (const { base, mr, normal } of archetype.maps ?? []) {
    for (const file of [base, mr, normal]) if (file) checkFile(file, `${archetype.id} map`);
  }
  checkMembers(archetype);
}

export const readRegionalHeader = (line: string): RegionalHeader => {
  const header = checked<RegionalHeader>(JSON.parse(line), HEADER_WIRE, 'header');
  if (!wholeRegionalBricks(header.tileBlocks)) fail('tileBlocks must span whole voxel bricks');
  const names = header.authoredLayers;
  if (
    names &&
    (!names.length ||
      names.some((name, i) => !validAuthoredLayer(name) || (i > 0 && names[i - 1]! >= name)))
  )
    fail('invalid authoredLayers');
  checkFile(header.scene, 'scene');
  const { terrain, archetype: shared } = header.arrays;
  checkArray(terrain, {}, 'terrain array');
  if (shared) {
    checkArray(shared, { glowFrom: wireRequired('index') }, 'archetype array');
    if (shared.glowFrom > shared.layers.length) fail('archetype array.glowFrom is past its layers');
  }
  header.propPages?.forEach(checkPage);
  for (const archetype of header.archetypes) checkRegionalDesign(header, archetype, false);
  return header;
};

export const REGIONAL_PACK_BYTES = 2 * 1024 * 1024;

/** Each 4 by 4 Morton subtree starts a fresh sequence of bounded containers. */
export function regionalContainerGroup({
  level,
  x,
  z,
}: Pick<RegionalTileRecord, 'level' | 'x' | 'z'>) {
  const side = 2 ** Math.max(0, 2 - level);
  return `regions/${Math.max(2, level)}_${Math.floor(x / side)}_${Math.floor(z / side)}_`;
}

/** Advance in physical byte order. A container may cross tile records, never a gap. */
export function regionalContainerCursor(firstOffset = 0) {
  const seen = new Set<string>();
  let current: RegionalFileRef | undefined;
  let end = 0;
  function finish() {
    if (current && end !== current.bytes) fail('unclaimed container bytes');
  }
  function take(file: RegionalFileRef, ranges: readonly RegionalRange[]) {
    if (file.path !== current?.path) {
      finish();
      if (seen.has(file.path) || seen.size >= REGIONAL_MAX_CONTAINERS)
        fail('invalid regional container count or order');
      seen.add(file.path);
      end = current ? 0 : firstOffset;
      current = file;
    }
    if (current.bytes !== file.bytes || current.sha256 !== file.sha256)
      fail('inconsistent regional container');
    for (const range of ranges) {
      if (range.offset !== end || range.length > file.bytes - end)
        fail('invalid regional container range');
      end += range.length;
    }
  }
  return {
    finish,
    tile(tile: RegionalTileRecord) {
      take(tile.pack, Object.values(tile.sections));
      for (const { file, ranges } of tile.voxels?.packs ?? []) take(file, ranges);
    },
  };
}

function checkBrickPacks(d: RegionalVoxelDirectory, shared = false) {
  let count = 0;
  for (const { file, ranges } of d.packs) {
    checkFragmentFile(file, 'brick pack');
    if (file.parts || file.bytes > REGIONAL_PACK_BYTES || !ranges.length)
      fail('invalid brick pack');
    let end = shared ? ranges[0]!.offset : 0;
    if (!isWireWhole(end, 0)) fail('invalid brick offset');
    for (const { offset, length, sha256 } of ranges) {
      if (
        offset !== end ||
        !isWireWhole(length, 1) ||
        length > file.bytes - end ||
        !/^sha256:[a-f0-9]{64}$/.test(sha256)
      )
        fail('invalid brick range');
      end += length;
      count++;
    }
    if (!shared && end !== file.bytes) fail('unclaimed brick bytes');
  }
  const seen = new Set<string>();
  for (const { at, palette, grid, light, solid } of d.bricks) {
    if (
      typeof solid !== 'boolean' ||
      at.length !== 3 ||
      at.some((n) => (n | 0) !== n || n < -0x8000000 || n >= 0x8000000) ||
      seen.has(at.join()) ||
      [palette, grid, light].some((i) => !isWireWhole(i, 0) || i >= count)
    )
      fail('invalid brick address');
    seen.add(at.join());
  }
}

const readTile = (value: unknown): RegionalTileRecord => {
  const tile = checked<RegionalTileRecord>(value, TILE_WIRE, 'tile');
  const error = tile.wayEdgeErrorBlocks;
  if (
    !Number.isSafeInteger(error) ||
    error < -1 ||
    error > Math.min(2 ** tile.level, 0x7fff_ffff) ||
    ((!tile.level || !tile.children) && error !== 0)
  ) {
    fail('invalid way edge error');
  }
  if (tile.voxels) checkBrickPacks(tile.voxels, true);
  const pack = tile.pack;
  checkFragmentFile(pack, 'pack');
  if (pack.bytes > REGIONAL_PACK_BYTES) fail(`oversized regional pack: ${pack.path}`);
  if (pack.parts) fail(`${pack.path} is read by ranges and cannot lie in parts`);
  const label = `tile ${tile.level}/${tile.x}/${tile.z}`;
  for (const side of REGIONAL_SIDES) {
    const draw = tile.closing[side];
    if (
      !draw ||
      Object.keys(draw).length !== 2 ||
      !isWireWhole(draw.first, 0) ||
      !isWireWhole(draw.count, 0)
    )
      fail(label + '.closing.' + side + ' has an invalid mesh range');
  }
  if (
    tile.deckIndices % 6 ||
    tile.deckIndices > tile.closing.east.first ||
    (tile.level && tile.deckIndices)
  )
    fail(label + '.deckIndices has an invalid mesh range');
  let end = tile.sections.mesh?.offset ?? fail(label + ' lacks its mesh section');
  let last = -1;
  const order: readonly string[] = REGIONAL_SECTION_ORDER;
  for (const [name, range] of Object.entries(tile.sections)) {
    const place = order.indexOf(name);
    if (place <= last) fail(`${pack.path} has its ${name} section out of order`);
    last = place;
    if (
      !range ||
      Object.keys(range).length !== 3 ||
      !isWireWhole(range.offset, 0) ||
      range.offset !== end ||
      !isWireWhole(range.length, 1) ||
      typeof range.sha256 !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(range.sha256)
    )
      fail(label + '.' + name + ' has an invalid dependency range');
    if (range.length > pack.bytes - end) fail(`${label}.${name} runs past its pack`);
    end += range.length;
  }
  return tile;
};

/** A line after the header: a tile, or the end record that closes a complete index. */
export const readRegionalLine = (
  line: string,
): { readonly tile: RegionalTileRecord } | { readonly end: RegionalEnd } => {
  const value: unknown = JSON.parse(line);
  return typeof value === 'object' && value !== null && 'tiles' in value
    ? { end: checked<RegionalEnd>(value, END_WIRE, 'end') }
    : { tile: readTile(value) };
};

export const regionalTileKey = (level: number, x: number, z: number): string =>
  `${level}/${x}/${z}`;

export interface RegionalIndex {
  readonly header: RegionalHeader;
  readonly tiles: ReadonlyMap<string, RegionalTileRecord>;
}

const checkRegionalChildren = (
  tile: RegionalTileRecord,
  get: (key: string) => RegionalTileRecord | undefined,
) => {
  const { level, x, z, children } = tile;
  const key = regionalTileKey(level, x, z);
  for (let child = 0; child < 4; child += 1) {
    const name = regionalTileKey(level - 1, 2 * x + (child & 1), 2 * z + (child >> 1));
    if (!(children & (1 << child))) continue;
    const below = get(name) ?? fail(`misses ${name} under ${key}`);
    if (
      tile.wayEdgeErrorBlocks !== -1 &&
      (below.wayEdgeErrorBlocks === -1 || below.wayEdgeErrorBlocks > tile.wayEdgeErrorBlocks)
    )
      fail(`lost way refinement under ${key}`);
  }
};

/** Validate the layout before either a durable or an in-memory publication. */
export const checkRegionalSections = (
  tile: RegionalTileRecord,
  { minTx, minTz, maxTx, maxTz }: RegionalHeader['bounds'],
) => {
  const inside =
    tile.level === 0 && tile.x >= minTx && tile.x < maxTx && tile.z >= minTz && tile.z < maxTz;
  if (inside !== !!tile.voxels) fail('invalid voxel directory ownership');
  // An authenticated empty leaf has no lighting payload to fetch.
  const dark =
    inside &&
    !tile.voxels!.bricks.length &&
    !tile.placements &&
    !tile.sections.gi &&
    !tile.sections.ray;
  const needed: string[] = REGIONAL_SECTIONS[inside ? 'finest' : 'parent'].filter(
    (name) => !dark || (name !== 'gi' && name !== 'ray'),
  );
  if (tile.placements > 0) needed.push('placements');
  const missing = needed.find((name) => !tile.sections[name]);
  if (missing) fail(`${tile.pack.path} lacks its ${missing} section`);
  return inside;
};

/** The whole index; a missing end record, child or double tile is an error. */
export const readRegionalIndex = (text: string): RegionalIndex => {
  const lines = text.split('\n').filter((line) => line.length > 0);
  const header = readRegionalHeader(lines[0] ?? fail('is empty'));
  const tiles = new Map<string, RegionalTileRecord>();
  const cursor = regionalContainerCursor();
  let end: RegionalEnd | null = null;
  for (const line of lines.slice(1)) {
    if (end) fail('goes on after its end record');
    const record = readRegionalLine(line);
    if ('end' in record) {
      end = record.end;
      continue;
    }
    const { level, x, z } = record.tile;
    const key = regionalTileKey(level, x, z);
    if (tiles.has(key)) fail(`holds tile ${key} twice`);
    cursor.tile(record.tile);
    checkRegionalChildren(record.tile, (k) => tiles.get(k));
    tiles.set(key, record.tile);
  }
  if (!end || end.tiles !== tiles.size) fail('is cut off');
  cursor.finish();
  return { header, tiles };
};

/** Decode only complete catalog records, keeping their original generation ordinals. */
export const readRegionalCatalog = <K extends 'flights' | 'archetypes' | 'propPages'>(
  kind: K,
  page: RegionalIndexPage,
  text: string,
): NonNullable<RegionalHeader[K]> => {
  const { first, end } = page;
  if (page.kind !== kind || first === undefined || end === undefined || first < 0 || end < first)
    return fail('invalid catalog interval');
  const prefix = first === 0 ? ',"' + kind + '":[' : ',';
  if (!text.startsWith(prefix)) return fail('catalog boundary');
  const content = text.slice(prefix.length).replace(/\]\}\n$|\]$/, '');
  const rows = JSON.parse('[' + content + ']');
  if (rows.length !== end - first) return fail('short catalog page');
  return rows;
};

const addRegionalLayer = (
  add: (file?: RegionalFileRef) => void,
  array: RegionalTextureArray | RegionalPropPage,
  index: number,
) => {
  for (const slot of regionalTextureSlots(array)) {
    add(slot.files[index] ?? fail('missing layer'));
    if (typeof array.layers !== 'number') {
      const border = array.layers[index]!.borderLayer;
      if (border >= 0) add(slot.files[border]);
    }
  }
};

/** Files required by the selected leaves, including only explicitly requested interiors. */
export const regionalDependencyFiles = (
  arrays: RegionalArrays,
  tiles: Iterable<RegionalTileRecord>,
  archetypes: ReadonlyMap<number, RegionalArchetype>,
  props: ReadonlyMap<number, RegionalPropPage>,
  selected: ReadonlyMap<number, readonly RegionalFragment[]>,
  furniture: Iterable<RegionalArchetype>,
) => {
  props.forEach(checkPage);
  const refs = new Map<string, RegionalFileRef>();
  const add = (ref?: RegionalFileRef) =>
    ref && refs.set(ref.path, checkFile(ref, 'dependency', false));
  const addGeometry = (file: RegionalFileRef, layers: readonly number[]) => {
    add(file);
    for (const index of layers)
      addRegionalLayer(add, arrays.archetype ?? fail('missing archetype array'), index);
  };
  const addModel = (model: RegionalArchetype, batch?: RegionalBatch) => {
    for (const file of model.files) addGeometry(file, file.layers ?? []);
    if (batch) {
      for (const s of batch.surfaces)
        addRegionalLayer(add, props.get(s.page) ?? fail('missing prop page'), s.layer);
      return;
    }
    for (const m of model.maps ?? []) {
      add(m.base);
      add(m.normal);
      add(m.mr);
    }
  };
  for (const tile of tiles)
    for (const index of tile.terrainLayers ?? []) addRegionalLayer(add, arrays.terrain, index);
  for (const [id, model] of archetypes) {
    for (const { file, layers } of selected.get(id) ?? []) addGeometry(file, layers);
    addModel(model, model.batch);
  }
  for (const model of furniture) addModel(model);
  return refs;
};

/** The files the header names, each once; materials of a model may share a map. */
export const regionalHeaderFiles = ({
  scene,
  arrays,
  propPages = [],
  archetypes,
}: RegionalHeader): readonly RegionalFileRef[] => {
  const refs = [
    scene,
    ...[...Object.values(arrays), ...propPages]
      .flatMap(regionalTextureSlots)
      .flatMap((slot) => slot.files),
    ...archetypes.flatMap(({ files, maps = [], voxels, fragments }) => [
      ...(fragments
        ? [...fragments.exterior, ...fragments.interior, ...fragments.distant].map((f) => f.file)
        : []),
      ...(voxels?.packs.map((p) => p.file) ?? []),
      ...files,
      ...maps.flatMap((map) => Object.values(map) as RegionalFileRef[]),
    ]),
  ];
  return [...new Map(refs.map((ref) => [ref.path, ref])).values()];
};

export const regionalIndexFile = ({
  generation,
  indexParts,
}: Pick<RegionalPointer, 'generation' | 'indexParts'>) => ({
  path: REGIONAL_INDEX_FILE,
  sha256: `sha256:${generation}`,
  parts: indexParts,
});

/** Enumerate one record at a time so publication can verify a streaming index. */
export const regionalRecordFiles = (
  record: RegionalHeader | RegionalTileRecord,
): readonly RegionalFileRef[] =>
  'pack' in record
    ? [record.pack, ...(record.voxels?.packs.map(({ file }) => file) ?? [])]
    : regionalHeaderFiles(record);

/** Logical files in publication order, with whole-file and optional part digests. */
export const regionalGenerationFiles = (
  { header, tiles }: RegionalIndex,
  pointer: Pick<RegionalPointer, 'generation' | 'indexParts'>,
) => [
  regionalIndexFile(pointer),
  ...regionalRecordFiles(header),
  ...new Map(
    Array.from(tiles.values())
      .flatMap(regionalRecordFiles)
      .map((file) => [file.path, file]),
  ).values(),
];

/**
 * The top tick of the authored world, from the finest tiles of its bounds: the roots reach past
 * the bounds, and their reductions are too coarse to keep a roof.
 */
export const regionalTopTick = ({ header, tiles }: RegionalIndex): number => {
  const { bounds, floorTick } = header;
  let top = floorTick + 1;
  for (const { level, x, z, maxTick } of tiles.values()) {
    const inside = x >= bounds.minTx && x < bounds.maxTx && z >= bounds.minTz && z < bounds.maxTz;
    if (level === 0 && inside) top = Math.max(top, maxTick);
  }
  return top;
};

/** Blocks from `eye` to the square of a tile, along the longer axis. */
const gap = (
  tileBlocks: number,
  level: number,
  x: number,
  z: number,
  eye: readonly [number, number],
): number => {
  const side = tileBlocks * 2 ** level;
  const axis = (from: number, at: number) => Math.max(from - at, at - (from + side), 0);
  return Math.max(axis(x * side, eye[0]), axis(z * side, eye[1]));
};

/** Blocks the eye can move away before a tile stops giving way to its children. */
const slack = (
  tileBlocks: number,
  tile: Pick<RegionalTileRecord, 'errorTicks' | 'wayEdgeErrorBlocks'>,
  [level, x, z]: readonly [number, number, number],
  eye: readonly [number, number],
  reach: number,
  pixelsPerBlock?: () => number,
): number => {
  const error = tile.wayEdgeErrorBlocks;
  if (error < 0 || (error > 0 && !(error * (pixelsPerBlock?.() ?? Infinity) <= 1))) return Infinity;
  return tile.errorTicks * reach - gap(tileBlocks, level, x, z, eye);
};

/** The least of that over the tiles above the finest tile `(x, z)`: how near it is to going. */
export const regionalFineSlack = (
  { header, tiles }: Parameters<typeof selectRegionalTiles>[0],
  x: number,
  z: number,
  eye: readonly [number, number],
  reach: number,
  pixelsPerBlock?: (key: string) => number,
): number => {
  let least = Infinity;
  for (let level = 1; level <= header.rootLevel; level += 1) {
    const at = [level, Math.floor(x / 2 ** level), Math.floor(z / 2 ** level)] as const;
    const key = regionalTileKey(...at);
    const ppb = pixelsPerBlock && (() => pixelsPerBlock(key));
    least = Math.min(least, slack(header.tileBlocks, tiles.get(key)!, at, eye, reach, ppb));
  }
  return least;
};

/**
 * The tiles to show from `eye`, in whole blocks: a tile gives way to its children while it stands
 * closer than `reach` blocks per tick or if its way edges cannot be shown within one physical pixel.
 */
export const selectRegionalTiles = (
  index: {
    readonly header: Pick<RegionalHeader, 'tileBlocks' | 'rootLevel' | 'roots'>;
    readonly tiles: ReadonlyMap<
      string,
      Pick<RegionalTileRecord, 'children' | 'errorTicks' | 'wayEdgeErrorBlocks'>
    >;
  },
  eye: readonly [number, number],
  reach: number,
  pixelsPerBlock?: (key: string) => number,
): string[] => {
  const { header, tiles } = index;
  const shown: string[] = [];
  const visit = (level: number, x: number, z: number): void => {
    const key = regionalTileKey(level, x, z);
    const tile = tiles.get(key) ?? fail(`misses ${key}`);
    const ppb = pixelsPerBlock && (() => pixelsPerBlock(key));
    const near = slack(header.tileBlocks, tile, [level, x, z], eye, reach, ppb) > 0;
    if (level === 0 || tile.children === 0 || !near) {
      shown.push(key);
      return;
    }
    for (let child = 0; child < 4; child += 1) {
      if (tile.children & (1 << child)) {
        visit(level - 1, 2 * x + (child & 1), 2 * z + (child >> 1));
      }
    }
  };
  for (const [x, z] of header.roots) visit(header.rootLevel, x, z);
  return shown;
};

/** The baked visibility and light halo read by cutLeaf, in blocks. */
export const REGIONAL_LEAF_PAD = 16;

/** The block belongs to floor(block / tileBlocks), including at negative seams. */
export const regionalChunkKey = (
  world: string,
  { level, x, z }: Pick<RegionalTileRecord, 'level' | 'x' | 'z'>,
): string => `${world}/${regionalTileKey(level, x, z)}`;

export interface RegionalRevision {
  readonly world: string;
  /** Hex digest of the original index, as in current.json. */
  readonly baseDigest: string;
  /** Load epoch, advanced on every reopen even if the digest is unchanged. */
  readonly generation: number;
  readonly revision: number;
}
