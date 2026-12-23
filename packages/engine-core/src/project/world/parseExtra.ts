import { WORLD_CAVE_LIGHTINGS, worldFields } from '../../../../library/sdk/language/world';
import type { DeclSchema } from '@ashfox/internal-contracts';
import { WORLD_BRIDGE_MAX_DIMENSION } from './limits';
import type { AshfoxBlock, AshfoxExpr, AshfoxNamedBlock } from '../program/syntax/blockAst';
import type { SourceSpan } from '../source/contract';
import {
  WORLD_CHAMBER_PILLARS,
  WORLD_FOUNDATION_RULES,
  type WorldBridgeSpec,
  type WorldCaveBranchSpec,
  type WorldCaveChamberSpec,
  type WorldCaveSpec,
  type WorldPoiSpec,
  type WorldScatterClusterSpec,
} from './contract';
import {
  readWorldBlock,
  readBool,
  readCoord2Or3,
  readEnum,
  readFacingDeg,
  readIdent,
  readList,
  readNonNeg,
  readNum,
  readPositiveInt,
  readPositiveNum,
  readVec2,
  readWorldHeight,
} from './parseSpec';
import { failWorld } from './failure';

export const parseClusterBlock = (
  block: AshfoxBlock | null,
  file: string,
): WorldScatterClusterSpec | undefined => {
  if (!block) return undefined;
  const f = readWorldBlock(block, file, worldFields.cluster);
  const radius = f.get('radius', 16, (e) => readPositiveNum(e, file, 'cluster.radius'));
  const count = f.get('count', 5, (e) => readPositiveInt(e, file, 'cluster.count'));
  const spacing = f.get('spacing', 5, (e) => readPositiveNum(e, file, 'cluster.spacing'));
  if (spacing > radius) {
    return failWorld(
      file,
      f.spans.get('spacing') ?? f.spans.get('radius') ?? block.span,
      `cluster.spacing <= cluster.radius (${radius})`,
      String(spacing),
    );
  }
  return { radius, count, spacing };
};

export const splitBlockSubBlocks = (
  block: AshfoxBlock,
  { schema, children: allowedSubKinds }: { schema: DeclSchema; children: readonly string[] },
  file: string,
  ownerSpan: SourceSpan = block.span,
) => {
  const subs = new Map<string, AshfoxBlock>();
  const fields = readWorldBlock(
    block,
    file,
    schema,
    (child) => {
      if (child.kind === 'named-block' && allowedSubKinds.includes(child.blockKind)) {
        if (subs.has(child.blockKind)) {
          failWorld(file, child.span, `single ${child.blockKind} block`, 'duplicate');
        }
        subs.set(child.blockKind, child.block);
      } else {
        failWorld(file, child.span, `property or ${allowedSubKinds.join('/')}`, child.kind);
      }
    },
    ownerSpan,
  );
  return { ...fields, subs };
};

const readCaveCoord = (expr: AshfoxExpr, file: string) =>
  readCoord2Or3(expr, file, (y, f) => readWorldHeight(y, f, 'cave coordinate height'));

const readPositiveVec3 = (
  expr: AshfoxExpr,
  file: string,
  label: string,
): readonly [number, number, number] => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 3) {
    return failWorld(file, expr.span, `${label} (x, y, z) tuple`, expr.kind);
  }
  return [
    readPositiveNum(expr.elements[0]!, file, `${label}.x`),
    readPositiveNum(expr.elements[1]!, file, `${label}.y`),
    readPositiveNum(expr.elements[2]!, file, `${label}.z`),
  ];
};

const parseCaveChamber = (stmt: AshfoxNamedBlock, file: string): WorldCaveChamberSpec => {
  const id = stmt.name ?? failWorld(file, stmt.span, 'chamber <id>', 'anonymous');
  const f = readWorldBlock(stmt.block, file, worldFields.chamber, undefined, stmt.span);
  const at = readCaveCoord(f.req('at', 'chamber at'), file);
  return {
    id,
    span: stmt.span,
    at: at.pos,
    hasExplicitY: at.hasY,
    size: f.get('size', [8, 6, 8] as const, (e) => readPositiveVec3(e, file, 'chamber size')),
    skylight: f.get('skylight', 0, (e) => readNonNeg(e, file, 'non-negative chamber skylight')),
    pillars: f.get('pillars', 'natural', (e) =>
      readEnum(e, WORLD_CHAMBER_PILLARS, file, 'chamber pillars'),
    ),
  };
};

const parseCaveBranch = (stmt: AshfoxNamedBlock, file: string): WorldCaveBranchSpec => {
  const id = stmt.name ?? failWorld(file, stmt.span, 'branch <id>', 'anonymous');
  const f = readWorldBlock(stmt.block, file, worldFields.branch, undefined, stmt.span);
  const from = readCaveCoord(f.req('from', 'branch from'), file);
  const exit = f.opt('exit', (e) => readCaveCoord(e, file));
  const path = f.get('path', [], (e) => readList(e, (el) => readCaveCoord(el, file)));
  if (path.length === 0 && !exit) failWorld(file, stmt.span, 'branch path or exit', 'missing');
  const radius = f.opt('radius', (e) => readPositiveNum(e, file, 'branch radius'));
  const height = f.opt('height', (e) => readPositiveNum(e, file, 'branch height'));
  return {
    id,
    span: stmt.span,
    from: from.pos,
    fromHasY: from.hasY,
    ...(exit ? { exit: exit.pos } : {}),
    exitHasY: exit?.hasY ?? false,
    path,
    ...(radius !== undefined ? { radius } : {}),
    ...(height !== undefined ? { height } : {}),
  };
};

const parseCaveOptions = (f: ReturnType<typeof readWorldBlock>, file: string) => {
  const height = f.opt('height', (e) => readPositiveNum(e, file, 'cave height'));
  const waterLevel = f.opt('water_level', (e) => readNum(e, file));
  const lighting = f.opt('lighting', (e) =>
    readEnum(e, WORLD_CAVE_LIGHTINGS, file, 'cave lighting'),
  );
  const profile = f.opt('profile', (e) => readIdent(e, file, 'cave profile'));
  return {
    radius: f.get('radius', 3.5, (e) => readPositiveNum(e, file, 'cave radius')),
    ...(height !== undefined ? { height } : {}),
    connectRoads: f.get('connect_roads', false, (e) => readBool(e, file)),
    ...(waterLevel !== undefined ? { waterLevel } : {}),
    ...(lighting !== undefined ? { lighting } : {}),
    ...(profile !== undefined ? { profile } : {}),
  };
};

export const parseCaveBlock = (stmt: AshfoxNamedBlock, file: string): WorldCaveSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'cave <name>', 'anonymous');
  const chambers: WorldCaveChamberSpec[] = [];
  const branches: WorldCaveBranchSpec[] = [];
  const f = readWorldBlock(
    stmt.block,
    file,
    worldFields.cave,
    (child) => {
      if (child.kind === 'named-block' && child.blockKind === 'chamber') {
        chambers.push(parseCaveChamber(child, file));
      } else if (child.kind === 'named-block' && child.blockKind === 'branch') {
        branches.push(parseCaveBranch(child, file));
      } else {
        failWorld(file, child.span, 'cave property, chamber, or branch block', child.kind);
      }
    },
    stmt.span,
  );
  const entrance = readCaveCoord(f.req('entrance', 'cave entrance'), file);
  const exit = f.opt('exit', (e) => readCaveCoord(e, file));
  const path = f.get('path', [], (e) => readList(e, (el) => readCaveCoord(el, file)));
  if (path.length === 0 && !exit) {
    failWorld(file, f.exprs.get('path')?.span ?? stmt.span, 'non-empty cave path or exit', '[]');
  }
  return {
    name,
    file,
    span: stmt.span,
    entrance: entrance.pos,
    hasExplicitY: entrance.hasY,
    ...(exit ? { exit: exit.pos } : {}),
    exitHasY: exit?.hasY ?? false,
    path,
    ...parseCaveOptions(f, file),
    chambers,
    branches,
  };
};

export const parseBridgeBlock = (stmt: AshfoxNamedBlock, file: string): WorldBridgeSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'bridge <name>', 'anonymous');
  const f = readWorldBlock(stmt.block, file, worldFields.bridge, undefined, stmt.span);
  const width = f.opt('width', (e) =>
    readPositiveNum(e, file, 'bridge width', WORLD_BRIDGE_MAX_DIMENSION),
  );
  const style = f.opt('style', (e) => readIdent(e, file, 'bridge profile'));
  return {
    name,
    onRoad: readIdent(f.req('on', 'bridge on = <road>;'), file, 'road name'),
    at: readVec2(f.req('at', 'bridge at = (x, z);'), file),
    span: f.get('span', 12, (e) =>
      readPositiveNum(e, file, 'bridge span', WORLD_BRIDGE_MAX_DIMENSION),
    ),
    ...(width !== undefined ? { width } : {}),
    ...(style !== undefined ? { style } : {}),
  };
};

export const parsePoiBlock = (stmt: AshfoxNamedBlock, file: string): WorldPoiSpec => {
  const name = stmt.name ?? failWorld(file, stmt.span, 'poi <name>', 'anonymous');
  const f = readWorldBlock(stmt.block, file, worldFields.poi, undefined, stmt.span);
  const at = readCoord2Or3(f.req('at', 'poi at'), file);
  const foundationRule = f.opt('foundation_rule', (e) =>
    readEnum(e, WORLD_FOUNDATION_RULES, file, 'poi foundation_rule'),
  );
  const entryAnchor = f.opt('entry_anchor', (e) => readCoord2Or3(e, file).pos);
  const clearance = f.opt('clearance', (e) => readNonNeg(e, file, 'poi clearance'));
  return {
    name,
    asset: readIdent(f.req('asset', 'poi asset'), file, 'poi asset'),
    at: at.pos,
    hasExplicitY: at.hasY,
    facingDeg: f.get('facing', 0, (e) => readFacingDeg(e, file)),
    scale: f.get('scale', 1, (e) => readPositiveNum(e, file, 'poi scale')),
    ...(foundationRule !== undefined ? { foundationRule } : {}),
    ...(entryAnchor !== undefined ? { entryAnchor } : {}),
    ...(clearance !== undefined ? { clearance } : {}),
    span: stmt.span,
  };
};
