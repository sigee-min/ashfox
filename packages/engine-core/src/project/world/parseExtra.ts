import type {
  AshfoxBareStmt,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxNamedBlock,
} from '../program/syntax/blockAst';
import { assertClosedProps, assertSimpleAssign } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import type {
  WorldBridgeSpec,
  WorldCaveSpec,
  WorldCloudsSpec,
  WorldPlacementSpec,
  WorldPoiSpec,
  WorldScatterClusterSpec,
  WorldValleyMistSpec,
} from './contract';
import {
  collectWorldProps,
  failWorld,
  readBridgeStyle,
  readCaveKind,
  readCoord2Or3,
  readFacingDeg,
  readIdent,
  readNum,
  readOffsetVec3,
  readPositiveNum,
  readVec2,
} from './parseSpec';

const CLUSTER_KEYS = new Set(['radius', 'count', 'spacing']);
const PLACE_KEYS = new Set(['offset', 'facing', 'footprint']);
const CAVE_KEYS = new Set(['entrance', 'path', 'radius', 'kind']);
const BRIDGE_KEYS = new Set(['on', 'at', 'span', 'width', 'style']);
const POI_KEYS = new Set(['asset', 'at', 'facing', 'scale']);
const TOP_PLACE_KEYS = new Set(['at', 'facing', 'scale']);
const CLOUDS_KEYS = new Set(['altitude', 'coverage']);
const MIST_KEYS = new Set(['altitude', 'density']);

export const parsePlacementStmt = (stmt: AshfoxBareStmt, file: string): WorldPlacementSpec => {
  const exprs = stmt.items.filter((i) => i.kind === 'expr').map((i) => i.value);
  if (
    stmt.items.length !== 3 ||
    exprs.length !== 3 ||
    exprs[1]!.kind !== 'path' ||
    exprs[1]!.value !== 'as'
  ) {
    return failWorld(file, stmt.span, 'place <structure> as <alias> { ... }', 'malformed place');
  }
  const props = stmt.block ? collectWorldProps(stmt.block, file, PLACE_KEYS).exprs : new Map();
  return {
    structure: readIdent(exprs[0]!, file, 'structure name'),
    alias: readIdent(exprs[2]!, file, 'placement alias'),
    offset: props.has('offset') ? readOffsetVec3(props.get('offset')!, file) : ([0, 0, 0] as const),
    facingDeg: props.has('facing') ? readFacingDeg(props.get('facing')!, file) : 0,
    footprint: props.has('footprint') ? readVec2(props.get('footprint')!, file) : ([8, 8] as const),
  };
};

export const parseClusterBlock = (
  block: AshfoxBlock | null,
  file: string,
): WorldScatterClusterSpec | undefined => {
  if (!block) return undefined;
  const { exprs } = collectWorldProps(block, file, CLUSTER_KEYS);
  const radius = exprs.has('radius')
    ? readPositiveNum(exprs.get('radius')!, file, 'cluster.radius')
    : 16;
  const count = exprs.has('count')
    ? Math.max(1, Math.round(readPositiveNum(exprs.get('count')!, file, 'cluster.count')))
    : 5;
  const spacing = exprs.has('spacing')
    ? readPositiveNum(exprs.get('spacing')!, file, 'cluster.spacing')
    : 5;
  return { radius, count, spacing };
};

export const parseCloudsBlock = (block: AshfoxBlock, file: string): WorldCloudsSpec => {
  const { exprs } = collectWorldProps(block, file, CLOUDS_KEYS);
  const altitude = exprs.has('altitude') ? readNum(exprs.get('altitude')!, file) : 95;
  const coverage = exprs.has('coverage') ? readNum(exprs.get('coverage')!, file) : 0.45;
  if (!Number.isFinite(coverage) || coverage < 0 || coverage > 1) {
    failWorld(file, block.span, 'clouds.coverage in [0, 1]', String(coverage));
  }
  return { altitude, coverage };
};

export const parseValleyMistBlock = (block: AshfoxBlock, file: string): WorldValleyMistSpec => {
  const { exprs } = collectWorldProps(block, file, MIST_KEYS);
  const altitude = exprs.has('altitude') ? readNum(exprs.get('altitude')!, file) : 14;
  const density = exprs.has('density') ? readNum(exprs.get('density')!, file) : 0.35;
  if (!Number.isFinite(density) || density < 0 || density > 1) {
    failWorld(file, block.span, 'valley_mist.density in [0, 1]', String(density));
  }
  return { altitude, density };
};

export const splitBlockSubBlocks = (
  block: AshfoxBlock,
  allowedKeys: ReadonlySet<string>,
  allowedSubKinds: readonly string[],
  file: string,
) => {
  const exprs = new Map<string, AshfoxExpr>();
  const spans = new Map<string, SourceSpan>();
  const subs = new Map<string, AshfoxBlock>();
  for (const child of block.statements) {
    if (child.kind === 'assign') {
      assertSimpleAssign(child, file, failWorld);
      exprs.set(child.path, child.value);
      spans.set(child.path, child.span);
    } else if (child.kind === 'named-block' && allowedSubKinds.includes(child.blockKind)) {
      if (subs.has(child.blockKind)) {
        failWorld(file, child.span, `single ${child.blockKind} block`, 'duplicate');
      }
      subs.set(child.blockKind, child.block);
    } else {
      failWorld(file, child.span, `property or ${allowedSubKinds.join('/')}`, child.kind);
    }
  }
  assertClosedProps(exprs.keys(), allowedKeys, block.span, (k) => spans.get(k)!, file, failWorld);
  return { exprs, subs };
};

export const parseCaveBlock = (stmt: AshfoxNamedBlock, file: string): WorldCaveSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'cave <name>', 'anonymous');
  const { exprs } = collectWorldProps(stmt.block, file, CAVE_KEYS);
  const entExpr = exprs.get('entrance') ?? failWorld(file, stmt.span, 'cave entrance', 'missing');
  const entrance = readCoord2Or3(entExpr, file);
  const pathExpr = exprs.get('path') ?? failWorld(file, stmt.span, 'cave path', 'missing');
  const pathItems = pathExpr.kind === 'list' ? pathExpr.elements : [pathExpr];
  if (pathItems.length === 0) failWorld(file, pathExpr.span, 'non-empty cave path', '[]');
  return {
    name,
    entrance: entrance.pos,
    hasExplicitY: entrance.hasY,
    path: pathItems.map((el) => readCoord2Or3(el, file)),
    radius: exprs.has('radius') ? readPositiveNum(exprs.get('radius')!, file, 'cave radius') : 3.5,
    kind: exprs.has('kind') ? readCaveKind(exprs.get('kind')!, file) : 'cavern',
  };
};

export const parseBridgeBlock = (stmt: AshfoxNamedBlock, file: string): WorldBridgeSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'bridge <name>', 'anonymous');
  const { exprs } = collectWorldProps(stmt.block, file, BRIDGE_KEYS);
  const width = exprs.has('width')
    ? readPositiveNum(exprs.get('width')!, file, 'bridge width')
    : undefined;
  return {
    name,
    onRoad: exprs.has('on')
      ? readIdent(exprs.get('on')!, file, 'road name')
      : failWorld(file, stmt.span, 'bridge on = <road>;', 'missing'),
    at: exprs.has('at')
      ? readVec2(exprs.get('at')!, file)
      : failWorld(file, stmt.span, 'bridge at = (x, z);', 'missing'),
    span: exprs.has('span') ? readPositiveNum(exprs.get('span')!, file, 'bridge span') : 12,
    ...(width !== undefined ? { width } : {}),
    style: exprs.has('style') ? readBridgeStyle(exprs.get('style')!, file) : 'arch',
  };
};

export const parsePoiBlock = (stmt: AshfoxNamedBlock, file: string): WorldPoiSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'poi <name>', 'anonymous');
  const { exprs } = collectWorldProps(stmt.block, file, POI_KEYS);
  const at = readCoord2Or3(
    exprs.get('at') ?? failWorld(file, stmt.span, 'poi at', 'missing'),
    file,
  );
  return {
    name,
    asset: exprs.has('asset')
      ? readIdent(exprs.get('asset')!, file, 'poi asset')
      : failWorld(file, stmt.span, 'poi asset', 'missing'),
    at: at.pos,
    hasExplicitY: at.hasY,
    facingDeg: exprs.has('facing') ? readFacingDeg(exprs.get('facing')!, file) : 0,
    scale: exprs.has('scale') ? readPositiveNum(exprs.get('scale')!, file, 'poi scale') : 1,
  };
};

export const parseTopPlaceStmt = (stmt: AshfoxBareStmt, file: string): WorldPoiSpec => {
  const exprs = stmt.items.filter((i) => i.kind === 'expr').map((i) => i.value);
  if (
    stmt.items.length !== 3 ||
    exprs.length !== 3 ||
    exprs[1]!.kind !== 'path' ||
    exprs[1]!.value !== 'as'
  ) {
    return failWorld(file, stmt.span, 'place <asset> as <alias> { ... }', 'malformed place');
  }
  const props = stmt.block
    ? collectWorldProps(stmt.block, file, TOP_PLACE_KEYS).exprs
    : new Map<string, AshfoxExpr>();
  const at = readCoord2Or3(
    props.get('at') ?? failWorld(file, stmt.span, 'place at = (x, z);', 'missing'),
    file,
  );
  return {
    name: readIdent(exprs[2]!, file, 'placement alias'),
    asset: readIdent(exprs[0]!, file, 'asset name'),
    at: at.pos,
    hasExplicitY: at.hasY,
    facingDeg: props.has('facing') ? readFacingDeg(props.get('facing')!, file) : 0,
    scale: props.has('scale') ? readPositiveNum(props.get('scale')!, file, 'place scale') : 1,
  };
};
