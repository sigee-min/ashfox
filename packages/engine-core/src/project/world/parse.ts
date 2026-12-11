import type { WorldBoulevardSpec } from './boulevard/contract';
import { deepFreeze } from '../../immutable';
import { lowerOutputsStmt, type RawDeclaredOutput } from '../directory/declarations';
import { lowerPreviewFromBlock, type RawDeclaredPreview } from '../directory/previewDecl';
import { lowerCameraFromBlock } from '../directory/cameraDecl';
import type { AshfoxNamedBlock, AshfoxTopDecl } from '../program/syntax/blockAst';
import { parseAshfoxTokens } from '../program/syntax/blockParser';
import { lexProgramSource } from '../program/syntax/lex';
import { assertWellFormedSourceText } from '../workspace/path';
import type { SourceSpan } from '../source/contract';
import type {
  WorldBridgeSpec,
  WorldCaveSpec,
  WorldLandmarkSpec,
  WorldLandform,
  WorldLookSpec,
  WorldPoiSpec,
  WorldRegionSpec,
  WorldRoadSpec,
  WorldRouteSpec,
  WorldScatterSpec,
  WorldSettlementSpec,
  WorldSourceUnit,
  WorldEntryImport,
  WorldTerrainEdge,
  WorldTerrainSpec,
  WorldWaypointRef,
} from './contract';
import type { WorldZoneSpec } from './zone/contract';
import { WORLD_MAX_REGIONS } from './limits';
import {
  defaultLookBlock,
  parseLookBlock,
  type ParsedLookBlock,
  parseTerrainBlock,
  type ParsedTerrainBlock,
} from './parseBlocks';
import {
  parseRegionBlock,
  parseRoadBlock,
  parseRouteBlock,
  parseScatterBlock,
  parseSettlementBlock,
} from './parseLayout';
import { parseBridgeBlock, parseCaveBlock, parsePoiBlock } from './parseExtra';
import { parseBoulevardBlock } from './parseBoulevard';
import { parseLandmarkBlock, parseZoneBlock } from './parsePlay';
import { applyWaterBlock, createWaterDraft, type WorldWaterDraft } from './parseWater';
import { failWorld } from './parseSpec';
import {
  validateEntryImports,
  validateWorldBounds,
  validateWorldImportAliases,
  worldImportKind,
} from './validate';
import { WORLD_IMPLICIT_STD_MODULES } from '../stdlib/resolve';

interface WorldDraft {
  readonly file: string;
  readonly outputs: RawDeclaredOutput[];
  readonly previews: RawDeclaredPreview[];
  readonly entryImports: WorldEntryImport[];
  terrain: ParsedTerrainBlock | null;
  look: ParsedLookBlock | null;
  camera?: WorldSourceUnit['camera'];
  readonly water: WorldWaterDraft;
  readonly regions: WorldRegionSpec[];
  readonly settlements: WorldSettlementSpec[];
  readonly roads: WorldRoadSpec[];
  readonly routes: WorldRouteSpec[];
  readonly boulevards: WorldBoulevardSpec[];
  readonly scatters: WorldScatterSpec[];
  readonly caves: WorldCaveSpec[];
  readonly bridges: WorldBridgeSpec[];
  readonly pois: WorldPoiSpec[];
  readonly landmarks: WorldLandmarkSpec[];
  readonly zones: WorldZoneSpec[];
  readonly names: {
    readonly regions: Set<string>;
    readonly settlements: Set<string>;
    readonly roads: Set<string>;
    readonly routes: Set<string>;
    readonly boulevards: Set<string>;
    readonly scatters: Set<string>;
    readonly caves: Set<string>;
    readonly bridges: Set<string>;
    readonly pois: Set<string>;
    readonly landmarks: Set<string>;
    readonly zones: Set<string>;
  };
}

/** Declaration span of each parsed world item, for diagnostics raised after the walk. */
const ITEM_SPANS = new WeakMap<object, SourceSpan>();

const addUniqueItem = <T extends { readonly name: string }>(
  list: T[],
  names: Set<string>,
  item: T,
  kind: string,
  file: string,
  span: SourceSpan,
): void => {
  if (names.has(item.name)) failWorld(file, span, `unique ${kind} name`, item.name);
  names.add(item.name);
  ITEM_SPANS.set(item, span);
  list.push(item);
};

const NAMED_BLOCK_HANDLERS: Readonly<
  Record<string, (stmt: AshfoxNamedBlock, draft: WorldDraft) => void>
> = {
  preview: (stmt, draft) => draft.previews.push(lowerPreviewFromBlock(stmt, draft.file)),
  camera: (stmt, draft) => (draft.camera = lowerCameraFromBlock(stmt, draft.file, draft.camera)),
  terrain: (stmt, draft) => {
    if (draft.terrain) failWorld(draft.file, stmt.span, 'single terrain block', 'duplicate');
    draft.terrain = parseTerrainBlock(stmt, draft.file);
  },
  look: (stmt, draft) => {
    if (draft.look) failWorld(draft.file, stmt.span, 'single look block', 'duplicate');
    draft.look = parseLookBlock(stmt, draft.file);
  },
  water: (stmt, draft) => applyWaterBlock(stmt, draft.water, draft.file),
  region: (stmt, draft) => {
    if (draft.regions.length >= WORLD_MAX_REGIONS) {
      failWorld(
        draft.file,
        stmt.span,
        `at most ${WORLD_MAX_REGIONS} region blocks per world`,
        `region block ${draft.regions.length + 1}`,
      );
    }
    addUniqueItem(
      draft.regions,
      draft.names.regions,
      parseRegionBlock(stmt, draft.file),
      'region',
      draft.file,
      stmt.span,
    );
  },
  settlement: (stmt, draft) =>
    addUniqueItem(
      draft.settlements,
      draft.names.settlements,
      parseSettlementBlock(stmt, draft.file),
      'settlement',
      draft.file,
      stmt.span,
    ),
  road: (stmt, draft) =>
    addUniqueItem(
      draft.roads,
      draft.names.roads,
      parseRoadBlock(stmt, draft.file),
      'road',
      draft.file,
      stmt.span,
    ),
  route: (stmt, draft) =>
    addUniqueItem(
      draft.routes,
      draft.names.routes,
      parseRouteBlock(stmt, draft.file),
      'route',
      draft.file,
      stmt.span,
    ),
  boulevard: (stmt, draft) =>
    addUniqueItem(
      draft.boulevards,
      draft.names.boulevards,
      parseBoulevardBlock(stmt, draft.file),
      'boulevard',
      draft.file,
      stmt.span,
    ),
  scatter: (stmt, draft) =>
    addUniqueItem(
      draft.scatters,
      draft.names.scatters,
      parseScatterBlock(stmt, draft.file, draft.scatters.length),
      'scatter',
      draft.file,
      stmt.span,
    ),
  cave: (stmt, draft) =>
    addUniqueItem(
      draft.caves,
      draft.names.caves,
      parseCaveBlock(stmt, draft.file),
      'cave',
      draft.file,
      stmt.span,
    ),
  bridge: (stmt, draft) =>
    addUniqueItem(
      draft.bridges,
      draft.names.bridges,
      parseBridgeBlock(stmt, draft.file),
      'bridge',
      draft.file,
      stmt.span,
    ),
  poi: (stmt, draft) =>
    addUniqueItem(
      draft.pois,
      draft.names.pois,
      parsePoiBlock(stmt, draft.file),
      'poi',
      draft.file,
      stmt.span,
    ),
  landmark: (stmt, draft) =>
    addUniqueItem(
      draft.landmarks,
      draft.names.landmarks,
      parseLandmarkBlock(stmt, draft.file),
      'landmark',
      draft.file,
      stmt.span,
    ),
  zone: (stmt, draft) =>
    addUniqueItem(
      draft.zones,
      draft.names.zones,
      parseZoneBlock(stmt, draft.file),
      'zone',
      draft.file,
      stmt.span,
    ),
};

const handleNamedBlock = (stmt: AshfoxNamedBlock, draft: WorldDraft): void => {
  const handler = NAMED_BLOCK_HANDLERS[stmt.blockKind];
  if (handler) {
    handler(stmt, draft);
    return;
  }
  failWorld(draft.file, stmt.span, 'world declaration block', stmt.blockKind, [
    ...Object.keys(NAMED_BLOCK_HANDLERS),
  ]);
};

const validateWaypoints = (
  refs: readonly WorldWaypointRef[],
  anchors: ReadonlySet<string>,
  file: string,
): void => {
  const candidates = [...anchors];
  for (const ref of refs) {
    if (ref.kind === 'anchor' && !anchors.has(ref.name)) {
      failWorld(
        file,
        {
          start: { offset: 0, line: 1, column: 1 },
          end: { offset: 0, line: 1, column: 1 },
        },
        'declared settlement or region anchor',
        ref.name,
        candidates,
      );
    }
  }
};

const parseTopWorldDecl = (source: string, file: string): AshfoxTopDecl => {
  assertWellFormedSourceText(source);
  const lexical = lexProgramSource(source);
  if (lexical.diagnostics.length > 0) {
    const d = lexical.diagnostics[0]!;
    return failWorld(file, d.span, 'valid ashfox 1 world source', d.message);
  }
  const tokens = [...lexical.tokens];
  const isWorldTop =
    tokens[0]?.value === 'ashfox' &&
    tokens[1]?.value === '1' &&
    tokens[2]?.kind === 'identifier' &&
    tokens[2].value === 'world';
  if (isWorldTop) tokens[2] = { ...tokens[2]!, value: 'module' };
  const parsed = parseAshfoxTokens(tokens, source, file);
  if (parsed.diagnostics.length > 0 || parsed.file === null) {
    const first = parsed.diagnostics[0];
    return failWorld(
      file,
      first?.span ?? {
        start: { offset: 0, line: 1, column: 1 },
        end: { offset: 0, line: 1, column: 1 },
      },
      'valid world syntax',
      first?.message ?? 'syntax error',
    );
  }
  if (!isWorldTop) return failWorld(file, parsed.file.top.span, 'world', parsed.file.top.kind);
  return parsed.file.top;
};

const createEmptyDraft = (file: string): WorldDraft => ({
  file,
  outputs: [],
  previews: [],
  entryImports: [],
  terrain: null,
  look: null,
  water: createWaterDraft(),
  regions: [],
  settlements: [],
  roads: [],
  routes: [],
  boulevards: [],
  scatters: [],
  caves: [],
  bridges: [],
  pois: [],
  landmarks: [],
  zones: [],
  names: {
    regions: new Set(),
    settlements: new Set(),
    roads: new Set(),
    routes: new Set(),
    boulevards: new Set(),
    scatters: new Set(),
    caves: new Set(),
    bridges: new Set(),
    pois: new Set(),
    landmarks: new Set(),
    zones: new Set(),
  },
});

const validateAllRoutes = (draft: WorldDraft, regions: readonly WorldRegionSpec[]): void => {
  const anchors = new Set<string>([
    ...regions.map((r) => r.name),
    ...draft.settlements.map((s) => s.name),
  ]);
  for (const road of draft.roads)
    validateWaypoints([road.from, ...road.through, road.to], anchors, draft.file);
  for (const route of draft.routes)
    validateWaypoints([route.from, ...route.through, route.to], anchors, draft.file);
  const pathNames = new Set<string>([
    ...draft.roads.map((r) => r.name),
    ...draft.routes.map((r) => r.name),
  ]);
  for (const bridge of draft.bridges) {
    if (!pathNames.has(bridge.onRoad)) {
      failWorld(
        draft.file,
        {
          start: { offset: 0, line: 1, column: 1 },
          end: { offset: 0, line: 1, column: 1 },
        },
        'declared road or route name',
        bridge.onRoad,
        [...pathNames],
      );
    }
  }
};

const LANDLOCKED_LANDFORMS: ReadonlySet<WorldLandform> = new Set([
  'basin',
  'alpine_valley',
  'canyon',
]);

const resolveBaseTerrain = (draft: WorldDraft): ParsedTerrainBlock =>
  draft.terrain ?? {
    size: 512,
    chunkSize: 128,
    streaming: false,
    seaLevel: 0,
    oceanFloor: -24,
    seed: 1,
    chunkQuads: 64,
    erosion: { hydraulic: 0.5, thermal: 0.35 },
    hydrology: { rivers: 4, lakes: 1 },
  };

const resolveWorldRegions = (draft: WorldDraft, terrainSize: number): WorldRegionSpec[] =>
  draft.regions.length > 0
    ? draft.regions
    : [
        {
          name: 'primary',
          landform: 'alpine_valley',
          at: [0, 0],
          radius: terrainSize * 0.42,
          elevation: Math.round(Math.max(64, Math.min(90, terrainSize * 0.5))),
          climate: 'temperate',
          blend: terrainSize * 0.1,
          coastalPlain: 0.45,
          coastWarp: 0.3,
          ruggedness: 0.5,
        },
      ];

const resolveWorldEdge = (
  explicitEdge: WorldTerrainEdge | undefined,
  regions: readonly WorldRegionSpec[],
): WorldTerrainEdge =>
  explicitEdge ??
  (regions.some((r) => LANDLOCKED_LANDFORMS.has(r.landform)) ? 'landlocked' : 'ocean');

/**
 * Binds a design look preset (`preset = alias.Design`) to its import, which then leaves the
 * entry imports; a world without a `look` block gets the default std preset.
 */
const bindWorldLook = (
  draft: WorldDraft,
  headerSpan: SourceSpan,
): { readonly look: WorldLookSpec; readonly entryImports: WorldEntryImport[] } => {
  const parsed = draft.look ?? defaultLookBlock(headerSpan);
  const ref = parsed.preset;
  if (ref.kind === 'std') {
    return { look: { ...parsed, preset: ref }, entryImports: draft.entryImports };
  }
  const imp = draft.entryImports.find((i) => i.alias === ref.alias);
  if (!imp) {
    return failWorld(
      draft.file,
      parsed.span,
      'imported look module alias',
      ref.alias,
      draft.entryImports.map((i) => i.alias),
    );
  }
  return {
    look: { ...parsed, preset: { ...ref, path: imp.path } },
    entryImports: draft.entryImports.filter((i) => i !== imp),
  };
};

/** Every module a world depends on: its imports and the canonical implicit world std modules. */
export const worldSourceImports = (unit: WorldSourceUnit): readonly { readonly path: string }[] => [
  ...unit.entryImports,
  ...(unit.look.preset.kind === 'design' ? [{ path: unit.look.preset.path }] : []),
  ...WORLD_IMPLICIT_STD_MODULES.map((path) => ({ path })),
];

/**
 * Parses and validates a native `ashfox 1` `world <id> { ... }` source into an immutable `WorldSourceUnit`.
 * Worlds importing resident models must use their canonical workspace-relative file path so
 * imports resolve against the workspace asset buckets, not the host filesystem.
 */
export const parseWorldSource = (source: string, file = 'world.ashfox'): WorldSourceUnit => {
  const top = parseTopWorldDecl(source, file);
  const draft = createEmptyDraft(file);
  for (const stmt of top.block.statements) {
    const outputs = lowerOutputsStmt(stmt, file);
    if (outputs !== null) draft.outputs.push(...outputs);
    else if (stmt.kind === 'import')
      draft.entryImports.push({
        kind: worldImportKind(file, stmt.path),
        alias: stmt.alias,
        path: stmt.path,
        span: stmt.span,
      });
    else if (stmt.kind === 'named-block') handleNamedBlock(stmt, draft);
    else if (stmt.kind === 'assign')
      failWorld(file, stmt.span, 'outputs assignment', stmt.path, ['outputs']);
    else failWorld(file, stmt.span, 'world block statement', stmt.kind);
  }
  const baseTerrain = resolveBaseTerrain(draft);
  const regions = resolveWorldRegions(draft, baseTerrain.size);
  const terrain: WorldTerrainSpec = {
    ...baseTerrain,
    edge: resolveWorldEdge(baseTerrain.edge, regions),
  };
  validateAllRoutes(draft, regions);
  validateWorldImportAliases(draft.entryImports, file);
  const { look, entryImports } = bindWorldLook(draft, top.span);
  validateEntryImports(entryImports, draft.settlements, draft.boulevards, file);
  const fallbackSpan = top.span;
  validateWorldBounds(
    { ...draft, terrain, regions, look, water: draft.water.world ?? undefined },
    file,
    (item) => ITEM_SPANS.get(item) ?? fallbackSpan,
  );
  return deepFreeze({
    kind: 'world',
    id: top.name,
    outputs: draft.outputs,
    previews: draft.previews,
    entryImports,
    terrain,
    look,
    ...(draft.camera ? { camera: draft.camera } : {}),
    ...(draft.water.world ? { water: draft.water.world } : {}),
    ...(draft.water.bodies.length > 0 ? { waterBodies: draft.water.bodies } : {}),
    regions,
    settlements: draft.settlements,
    roads: draft.roads,
    routes: draft.routes,
    boulevards: draft.boulevards,
    scatters: draft.scatters,
    caves: draft.caves,
    bridges: draft.bridges,
    pois: draft.pois,
    landmarks: draft.landmarks,
    zones: draft.zones,
  });
};
