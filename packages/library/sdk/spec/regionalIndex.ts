/**
 * The index of a regional world (#3720): one JSON record per line, a header, then every tile after
 * its children, then an end record. A runtime decides which tiles to show and when to load them.
 * It never decides what a tile holds, where something stands or how high water is.
 *
 * Positions are blocks in X and Z and half-block ticks in Y, from the terrain centre. A tile of
 * level `L` covers `tileBlocks * 2^L` blocks and is named by `(level, x, z)`. A pack is one file
 * of sections; each section has its byte range and digest. A point `p` of an archetype file, in
 * blocks, lands on `anchor + turn(p - pivot)` at the height of its placement; quarter turn 1
 * carries +Z to +X.
 *
 * Files are named by place, not by content, and a change in one tile can rewrite its neighbours
 * too: the light of a finest tile reads 16 blocks past its border. A cache goes by the digests.
 *
 * The header names one scene file, which holds what is true of the whole world. What a kind of
 * thing does, lights and gives off stands once in its archetype.
 *
 * Module runs only the shared wire rules, so every host loads it as-is.
 */
import type { AmbientPresetId, WorldAmbientPresetMap } from './ambient.ts';
import type { WorldTimeStage } from './timeStages.ts';
import type { WorldAmbiencePresetWire } from './ambience.ts';
import type { ResolvedWater } from './waterWire.ts';
import { wireRecordError, wireRequired, type WireTable } from './wire.ts';
import type { WorldAtmosphereWire, WorldManifestWire } from './worldManifest.ts';

export const REGIONAL_INDEX_FORMAT = 'ashfox-regional';
/** The index file of a generation. */
export const REGIONAL_INDEX_FILE = 'index.jsonl';
/**
 * The sections every tile carries. A finest tile adds `sub` where it has a basement,
 * `placements` where it owns some and `decoration` where small plants grow.
 */
export const REGIONAL_SECTIONS = {
  finest: ['mesh', 'height', 'nav', 'gi', 'ray'],
  parent: ['mesh'],
} as const;

/**
 * The order of the sections in a pack, part of the format. A runtime that needs no bricks reads
 * the front of the file only, and one that lights near tiles later reads `gi` and `ray` as one
 * range from the end.
 */
export const REGIONAL_SECTION_ORDER = [
  'mesh',
  'height',
  'nav',
  'sub',
  'placements',
  'decoration',
  'gi',
  'ray',
] as const;

/** What a writer hands a publisher: `index` parts are appended, every other file comes whole. */
export type RegionalOutput =
  | { readonly kind: 'file'; readonly path: string; readonly bytes: Uint8Array }
  | { readonly kind: 'index'; readonly bytes: Uint8Array };

export interface RegionalFileRef {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface RegionalRange {
  readonly offset: number;
  readonly length: number;
  readonly sha256: string;
}

type RegionalPoint = readonly [number, number, number];

/**
 * A lamp of a design, in blocks from the pivot. The light of a world is this moved by one
 * placement, and its id the placement id and this id.
 */
export interface RegionalLight {
  readonly id: string;
  readonly sourceKind: 'building' | 'poi';
  readonly fixture: string;
  readonly position: RegionalPoint;
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  readonly flicker?: number;
  readonly shadow?: boolean;
  /** The room of an indoor light: a light pool keeps it for a viewer inside. */
  readonly enclosure?: { readonly min: RegionalPoint; readonly max: RegionalPoint };
  /** `night` is a lamp outdoors; the two others burn in the room of `enclosure`. */
  readonly when: 'night' | 'interior' | 'basement';
}

/** Particles a design gives off, such as the smoke of a chimney. */
export interface RegionalEmitter {
  readonly preset: AmbientPresetId;
  readonly position: RegionalPoint;
  readonly radius?: number;
}

export interface RegionalDesign {
  /** The fields of the actor design; `flightClearance` in half-block ticks for a flyer. */
  readonly behaviour?: Readonly<Record<string, unknown>> & { readonly actor: string };
  readonly lights?: readonly RegionalLight[];
  readonly emitters?: readonly RegionalEmitter[];
}

/** A sound of the world: it plays where all of its conditions hold. */
export interface RegionalSoundRule {
  readonly name: string;
  /** A key of `presets`. */
  readonly preset: string;
  readonly nearWaterMeters?: number;
  readonly aboveMeters?: number;
  readonly belowMeters?: number;
  readonly stages?: readonly string[];
  readonly space?: 'inside' | 'outside';
}

/** The scene file of a generation: what holds for the whole world. */
export interface RegionalScene {
  readonly id: string;
  readonly atmosphere: WorldAtmosphereWire;
  /** Metres. */
  readonly seaLevel: number;
  readonly water: readonly ResolvedWater[];
  readonly previews: NonNullable<WorldManifestWire['previews']>;
  readonly worldState: {
    readonly urbanStageLighting: boolean;
    readonly defaultStage: WorldTimeStage;
    readonly timeStages: readonly { readonly stage: WorldTimeStage }[];
    readonly weatherPresets: readonly { readonly preset: string }[];
    readonly life: { readonly ambientPresets: WorldAmbientPresetMap };
  };
  readonly soundscape: {
    readonly rules: readonly RegionalSoundRule[];
    readonly presets: Readonly<
      Record<string, WorldAmbiencePresetWire & { readonly stageMask: number }>
    >;
    /** Preset id that plays with a weather, by its condition. */
    readonly weather: Readonly<Record<string, string>>;
  };
}

export interface RegionalArchetype extends RegionalDesign {
  readonly id: string;
  /** Point of the files, in blocks of X and Z, that lands on the anchor of a placement. */
  readonly pivot: readonly [number, number];
  /** Always with `exterior.glb`, the model a runtime draws. */
  readonly files: readonly (RegionalFileRef & { readonly role: string })[];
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

export interface RegionalHeader {
  readonly format: typeof REGIONAL_INDEX_FORMAT;
  /** Digest of the sources the world was built from. */
  readonly revision: string;
  readonly seed: number;
  readonly blockMeters: number;
  /** No tile goes below it. */
  readonly floorTick: number;
  readonly tileBlocks: number;
  /** Finest tiles of the world, upper bounds excluded. */
  readonly bounds: {
    readonly minTx: number;
    readonly minTz: number;
    readonly maxTx: number;
    readonly maxTz: number;
  };
  readonly rootLevel: number;
  readonly roots: readonly (readonly [number, number])[];
  readonly scene: RegionalFileRef;
  readonly textures: readonly RegionalFileRef[];
  readonly archetypes: readonly RegionalArchetype[];
  readonly flights: readonly RegionalFlight[];
}

/** One placement in the `placements` section of the finest tile that owns it. */
export interface RegionalPlacement {
  readonly id: string;
  readonly archetype: number;
  /** Anchor in blocks; the centre of a cell or of a footprint. */
  readonly x: number;
  readonly z: number;
  readonly y: number;
  readonly turn: 0 | 1 | 2 | 3;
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
  readonly level: number;
  readonly x: number;
  readonly z: number;
  /** Bit `dz * 2 + dx` for each child that exists. */
  readonly children: number;
  /** Bit of each of the eight neighbours of the same level inside the world, row by row. */
  readonly neighbours: number;
  readonly minTick: number;
  readonly maxTick: number;
  /** Ticks the tile may stand off the finest tiles under it. */
  readonly errorTicks: number;
  /** Water levels in the tile, ascending. */
  readonly water: readonly number[];
  readonly triangles: number;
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
  roots: wireRequired('list'),
  scene: wireRequired('record'),
  textures: wireRequired('list'),
  archetypes: wireRequired('list'),
  flights: wireRequired('list'),
};

const TILE_WIRE: WireTable = {
  level: wireRequired('index'),
  x: wireRequired('finite'),
  z: wireRequired('finite'),
  children: wireRequired('index'),
  neighbours: wireRequired('index'),
  minTick: wireRequired('finite'),
  maxTick: wireRequired('finite'),
  errorTicks: wireRequired('index'),
  water: wireRequired('list'),
  triangles: wireRequired('index'),
  closing: wireRequired('record'),
  placements: wireRequired('index'),
  pack: wireRequired('record'),
  sections: wireRequired('record'),
};

const FILE_WIRE: WireTable = {
  path: wireRequired('text'),
  bytes: wireRequired('index'),
  sha256: wireRequired('text'),
};

const RANGE_WIRE: WireTable = {
  offset: wireRequired('index'),
  length: wireRequired('count'),
  sha256: wireRequired('text'),
};

const DRAW_WIRE: WireTable = { first: wireRequired('index'), count: wireRequired('index') };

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
  return file;
};

export const readRegionalHeader = (line: string): RegionalHeader => {
  const header = checked<RegionalHeader>(JSON.parse(line), HEADER_WIRE, 'header');
  checkFile(header.scene, 'scene');
  header.textures.forEach((file, at) => checkFile(file, `texture ${at}`));
  for (const archetype of header.archetypes) {
    for (const file of archetype.files) checkFile(file, archetype.id, false);
  }
  return header;
};

const readTile = (value: unknown): RegionalTileRecord => {
  const tile = checked<RegionalTileRecord>(value, TILE_WIRE, 'tile');
  const pack = checkFile(tile.pack, 'pack');
  const label = `tile ${tile.level}/${tile.x}/${tile.z}`;
  for (const side of REGIONAL_SIDES) {
    checked<RegionalDrawRange>(tile.closing[side], DRAW_WIRE, `${label}.closing.${side}`);
  }
  for (const [name, section] of Object.entries(tile.sections)) {
    const range = checked<RegionalRange>(section, RANGE_WIRE, `${label}.${name}`);
    if (range.offset + range.length > pack.bytes) fail(`${label}.${name} runs past its pack`);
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

/** The whole index; a missing end record, child or double tile is an error. */
export const readRegionalIndex = (text: string): RegionalIndex => {
  const lines = text.split('\n').filter((line) => line.length > 0);
  const header = readRegionalHeader(lines[0] ?? fail('is empty'));
  const tiles = new Map<string, RegionalTileRecord>();
  let end: RegionalEnd | null = null;
  for (const line of lines.slice(1)) {
    if (end) fail('goes on after its end record');
    const record = readRegionalLine(line);
    if ('end' in record) {
      end = record.end;
      continue;
    }
    const { level, x, z, children } = record.tile;
    const key = regionalTileKey(level, x, z);
    if (tiles.has(key)) fail(`holds tile ${key} twice`);
    for (let child = 0; child < 4; child += 1) {
      const name = regionalTileKey(level - 1, 2 * x + (child & 1), 2 * z + (child >> 1));
      if (children & (1 << child) && !tiles.has(name)) fail(`misses ${name} under ${key}`);
    }
    tiles.set(key, record.tile);
  }
  if (!end || end.tiles !== tiles.size) fail('is cut off');
  return { header, tiles };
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

/**
 * The tiles to show from `eye`, in whole blocks: a tile gives way to its children while it stands
 * closer than `reach` blocks for each tick it may be off. All in whole numbers, so that every
 * host picks the same tiles.
 */
export const selectRegionalTiles = (
  index: {
    readonly header: Pick<RegionalHeader, 'tileBlocks' | 'rootLevel' | 'roots'>;
    readonly tiles: ReadonlyMap<string, Pick<RegionalTileRecord, 'children' | 'errorTicks'>>;
  },
  eye: readonly [number, number],
  reach: number,
): string[] => {
  const { header, tiles } = index;
  const shown: string[] = [];
  const visit = (level: number, x: number, z: number): void => {
    const key = regionalTileKey(level, x, z);
    const tile = tiles.get(key) ?? fail(`misses ${key}`);
    const near = gap(header.tileBlocks, level, x, z, eye) < tile.errorTicks * reach;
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
