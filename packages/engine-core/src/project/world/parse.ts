import { SourceFailureError } from '../source/failure';
import type { WorldBoulevardSpec } from './boulevard/contract';
import { deepFreeze } from '../../immutable';
import { lowerOutputsStmt, type RawDeclaredOutput } from '../directory/declarations';
import {
  lowerCameraFromBlock,
  lowerPreviewFromBlock,
  type RawDeclaredPreview,
} from '../directory/previewDecl';
import { bindLookBlock, parseLookBlock, type ParsedLookBlock } from '../directory/lookDecl';
import type { AshfoxNamedBlock, AshfoxTopDecl } from '../program/syntax/blockAst';
import { parseAshfoxTokens, parseLexedProgram } from '../program/syntax/blockParser';
import { lexProgramSource } from '../program/syntax/lex';
import { assertWellFormedSourceText } from '../workspace/path';
import type { SourceSpan } from '../source/contract';
import type {
  WorldBridgeSpec,
  WorldCaveSpec,
  WorldLandmarkSpec,
  WorldLandform,
  WorldPendingConstraint,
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
} from './contract';
import type { WorldZoneSpec } from './zone/contract';
import { WORLD_MAX_REGIONS } from './limits';
import { parseTerrainBlock, type ParsedTerrainBlock } from './parseBlocks';
import {
  parseRegionBlock,
  parseRoadBlock,
  parseRouteBlock,
  parseFloraQuery,
  parseGrowthQuery,
  parseScatterBlock,
  parseSettlementBlock,
} from './parseLayout';
import { parseBridgeBlock, parseCaveBlock, parsePoiBlock } from './parseExtra';
import { parseBoulevardBlock } from './parseBoulevard';
import { parseLandmarkBlock, parseZoneBlock } from './parsePlay';
import {
  applyWaterBlock,
  createWaterDraft,
  waterSourceFields,
  type WorldWaterDraft,
} from './parseWater';
import { failWorld } from './parseSpec';
import {
  validateEntryImports,
  validateWorldBounds,
  validateWorldImportAliases,
  validateWorldRoutes,
  worldImportKind,
} from './validate';
import { implicitStdModules } from '../stdlib/resolve';

interface WorldDraft {
  ambienceRules?: string;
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
  readonly floraQueries: import('./contract').FloraQuery[];
  readonly growthQueries: import('./contract').GrowthQuery[];
  readonly scatters: WorldScatterSpec[];
  readonly caves: WorldCaveSpec[];
  readonly bridges: WorldBridgeSpec[];
  readonly pois: WorldPoiSpec[];
  readonly landmarks: WorldLandmarkSpec[];
  readonly zones: WorldZoneSpec[];
  readonly pendingConstraints: WorldPendingConstraint[];
  readonly names: {
    readonly regions: Set<string>;
    readonly settlements: Set<string>;
    readonly paths: Set<string>;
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
    draft.look = parseLookBlock(stmt, draft.file, failWorld);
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
      parseSettlementBlock(stmt, draft.file, draft.pendingConstraints),
      'settlement',
      draft.file,
      stmt.span,
    ),
  road: (stmt, draft) =>
    addUniqueItem(
      draft.roads,
      draft.names.paths,
      parseRoadBlock(stmt, draft.file, draft.pendingConstraints),
      'road',
      draft.file,
      stmt.span,
    ),
  route: (stmt, draft) =>
    addUniqueItem(
      draft.routes,
      draft.names.paths,
      parseRouteBlock(stmt, draft.file, draft.pendingConstraints),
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
  flora: (stmt, draft) => draft.floraQueries.push(parseFloraQuery(stmt, draft.file)),
  trees: (stmt, draft) => draft.growthQueries.push(parseGrowthQuery(stmt, draft.file, 'trees')),
  natural: (stmt, draft) => draft.growthQueries.push(parseGrowthQuery(stmt, draft.file, 'natural')),
  scatter: (stmt, draft) =>
    addUniqueItem(
      draft.scatters,
      draft.names.scatters,
      parseScatterBlock(stmt, draft.file, draft.scatters.length, draft.pendingConstraints),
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

const parseTopWorldDecl = (source: string, file: string): AshfoxTopDecl => {
  assertWellFormedSourceText(source);
  const lexical = lexProgramSource(source);
  const tokens = [...lexical.tokens];
  const isWorldTop =
    tokens[0]?.value === 'ashfox' &&
    tokens[1]?.value === '1' &&
    tokens[2]?.kind === 'identifier' &&
    tokens[2].value === 'world';
  if (isWorldTop) tokens[2] = { ...tokens[2]!, value: 'module' };
  // Worlds only use the bounded program recovery path for lexical failures.
  const parsed = lexical.diagnostics.length
    ? parseLexedProgram({ ...lexical, tokens }, source, file)
    : parseAshfoxTokens(tokens, source, file);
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
      undefined,
      parsed.diagnostics,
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
  floraQueries: [],
  growthQueries: [],
  scatters: [],
  caves: [],
  bridges: [],
  pois: [],
  landmarks: [],
  zones: [],
  pendingConstraints: [],
  names: {
    regions: new Set(),
    settlements: new Set(),
    paths: new Set(),
    boulevards: new Set(),
    scatters: new Set(),
    caves: new Set(),
    bridges: new Set(),
    pois: new Set(),
    landmarks: new Set(),
    zones: new Set(),
  },
});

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

const bindWorldPresets = (draft: WorldDraft, headerSpan: SourceSpan) => {
  const look = bindLookBlock(draft.look, draft.entryImports, headerSpan, draft.file, failWorld);
  const aliases = new Set<string>();
  if (draft.ambienceRules) aliases.add(draft.ambienceRules.split('.')[0]!);
  if (look.preset.kind === 'design') aliases.add(look.preset.alias);
  for (const road of draft.roads) {
    if (typeof road.surface !== 'string') aliases.add(road.surface.ref.split('.')[0]!);
  }
  for (const value of [
    draft.camera,
    draft.water.world,
    ...draft.water.bodies,
    ...draft.previews.map((v) => v.camera),
  ]) {
    const ref = value?.preset;
    if (ref?.includes('.')) aliases.add(ref.split('.')[0]!);
  }
  const presetImports = draft.entryImports.filter((i) => aliases.has(i.alias));
  const entryImports = draft.entryImports.filter((i) => !aliases.has(i.alias));
  return { look, entryImports, presetImports };
};

/** Every module a world depends on: its imports and the canonical implicit world std modules. */
export const worldSourceImports = (unit: WorldSourceUnit): readonly { readonly path: string }[] => [
  ...unit.entryImports,
  ...(unit.presetImports ?? []),
  ...implicitStdModules('world').map((path) => ({ path })),
];

const parseWorldStatements = (top: ReturnType<typeof parseTopWorldDecl>, draft: WorldDraft) => {
  const { file } = draft;
  SourceFailureError.readStatements(top.block.statements, (stmt) => {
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
    else if (stmt.kind === 'assign' && stmt.path === 'ambience') {
      if (
        draft.ambienceRules ||
        stmt.value.kind !== 'path' ||
        stmt.value.value.split('.').length !== 2
      )
        return failWorld(file, stmt.span, 'one qualified ambience rule list', stmt.path);
      draft.ambienceRules = stmt.value.value;
    } else if (stmt.kind === 'assign')
      failWorld(file, stmt.span, 'outputs assignment', stmt.path, ['outputs']);
    else failWorld(file, stmt.span, 'world block statement', stmt.kind);
  });
};
/**
 * Parses and validates a native `ashfox 1` `world <id> { ... }` source into an immutable `WorldSourceUnit`.
 * Worlds importing resident models must use their canonical workspace-relative file path so
 * imports resolve against the workspace asset buckets, not the host filesystem.
 */
export const parseWorldSource = (source: string, file = 'world.ashfox'): WorldSourceUnit => {
  const top = parseTopWorldDecl(source, file);
  const draft = createEmptyDraft(file);
  parseWorldStatements(top, draft);
  const baseTerrain = resolveBaseTerrain(draft);
  const regions = resolveWorldRegions(draft, baseTerrain.size);
  const terrain: WorldTerrainSpec = {
    ...baseTerrain,
    edge: resolveWorldEdge(baseTerrain.edge, regions),
  };
  validateWorldRoutes(draft, regions, draft.names.paths, file);
  validateWorldImportAliases(draft.entryImports, file);
  const { look, entryImports, presetImports } = bindWorldPresets(draft, top.span);
  validateEntryImports(entryImports, draft, file);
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
    ...(draft.ambienceRules ? { ambienceRules: draft.ambienceRules } : {}),
    ...(presetImports.length ? { presetImports } : {}),
    terrain,
    look,
    ...(draft.camera ? { camera: draft.camera } : {}),
    ...waterSourceFields(draft.water),
    regions,
    settlements: draft.settlements,
    roads: draft.roads,
    routes: draft.routes,
    boulevards: draft.boulevards,
    ...(draft.floraQueries.length ? { floraQueries: draft.floraQueries } : {}),
    ...(draft.growthQueries.length ? { growthQueries: draft.growthQueries } : {}),
    scatters: draft.scatters,
    caves: draft.caves,
    bridges: draft.bridges,
    pois: draft.pois,
    landmarks: draft.landmarks,
    zones: draft.zones,
    ...(draft.pendingConstraints.length ? { pendingConstraints: draft.pendingConstraints } : {}),
  });
};
