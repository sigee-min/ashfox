import type { HooksDocument } from '../../hooks/contract';
import { hasHooksContent } from '../../hooks/resolve';
import { deepFreeze } from '../../immutable';
import type { CompiledModel } from '../../model/compiled';
import type { ProjectDocument } from '../../model/document';
import {
  CUBE_FACE_FRAMES,
  sealCanonicalBoneFrame,
  type BoneNode,
  type SceneNode,
} from '../../model/scene';
import type { TextureAsset } from '../../model/texture';
import { createProjectDocument } from '../../project/create';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { assertClosedChoice } from '../../project/program/syntax/blockLowering';
import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { stateParts, toBlockState, type BlockState } from '../../project/structure/block';
import {
  OPENING_MATERIALS,
  OPTIONAL_ROOF_MATERIALS,
  ROOM_MATERIALS,
  StructureInputError,
  type CardinalFacing,
  type IntVec3,
  type MaterialFields,
  type ResolvedStructureUnit,
  type StructureDesignRef,
  type StructureOp,
  type StructurePaletteEntry,
  type StructureParamValue,
  type StructureSourceOp,
  type StructureSourceUnit,
} from '../../project/structure/contract';
import { evaluateScalarExpr, evaluateScalarInt } from '../../project/structure/expr';
import { ROOF_STYLES } from '../../project/structure/featureInterior';
import { failAst } from '../../project/structure/grammar';
import { readonlyCache } from '../../readonlyBuffer';
import { buildAssetProfile, createPropMeasure } from '../assets/assetProfile';
import { buildTreeHierarchy } from './tree/hierarchy';
import type {
  EvaluatedStructureResult,
  StructureAuditEvaluator,
  StructureFloorMeta,
  StructureGrid,
  StructureOpeningMeta,
  StructureProduct,
  StructureRoomMeta,
  StructureStairMeta,
} from './contract';
import { compileEvaluatedInteriors } from './interior/compile';
import { mergeInteriorHooks } from './interior/compile';
import { buildStructureBakedMesh } from './mesh/greedy';
import { collectEmissiveAliases, computeStructureLighting } from './mesh/lighting';
import { buildStructureLodLevels } from './mesh/greedy';
import {
  bodyObstruction,
  buildPlayableStructureMeta,
  evaluationBlockAt,
  hasStandSupport,
} from './meta';
import { ARCH_OP_HANDLERS, getStairMetas } from './opsArch';
import {
  CORE_OP_HANDLERS,
  createEvalState,
  createOpContext,
  failEval,
  finalizeEvaluatedGrid,
  IDENTITY_FRAME,
  verifyReachableHygiene,
  type EvalState,
  type StructureOpHandler,
} from './opsCore';
import {
  classifyFootprintCell,
  classifyRoomCell,
  isOctagonOutside,
  isOctagonPerimeter,
  OPPOSITE,
  readFacing,
  resolveSocketAnchors,
  toStructureFrame,
  TURN_LEFT,
  TURN_RIGHT,
  voxelAt,
} from './spatial';
import {
  describeBlockState,
  internGridState,
  type BlockCatalog,
  type BlockDescriptor,
  type GridState,
  type StructureCatalog,
} from './tiles';

// --- Cross-module design resolution & design variants ---

type Fields = Readonly<Record<string, StructureParamValue>>;
type Designs = Readonly<Record<string, Fields>>;
type DesignMap = ReadonlyMap<string, Designs>;
type Relative = (owner: string, spec: string) => string;
type MarkImport = (owner: string, alias: string) => void;

interface ResolvedStructureDesigns {
  readonly units: ReadonlyMap<string, ResolvedStructureUnit>;
  readonly designs: DesignMap;
  readonly usedImports: ReadonlyMap<string, ReadonlySet<string>>;
}

interface DesignScope {
  readonly block: (state: BlockState) => BlockState;
  readonly file: string;
  readonly lookup: (ref: StructureDesignRef, expected?: string) => StructureParamValue;
}

const checkDesignReferences = (
  file: string,
  expr: AshfoxExpr,
  fields: Readonly<Record<string, AshfoxExpr>>,
): void => {
  const visit = (child: AshfoxExpr) => checkDesignReferences(file, child, fields);
  if (expr.kind === 'path') {
    if (expr.segments.length > 1 || Object.hasOwn(fields, expr.value))
      failAst(file, expr.span, 'resolvable acyclic design reference', expr.value);
  } else if (expr.kind === 'binary') {
    visit(expr.left);
    visit(expr.right);
  } else if (expr.kind === 'unary') visit(expr.operand);
  else if (expr.kind === 'member') visit(expr.object);
  else if (expr.kind === 'call') expr.args.forEach(visit);
  else if (expr.kind === 'tuple') expr.elements.forEach(visit);
};

const lowerFields = (file: string, fields: Readonly<Record<string, AshfoxExpr>>): Fields => {
  const rec: Record<string, StructureParamValue> = Object.create(null);
  for (const [field, expr] of Object.entries(fields)) {
    checkDesignReferences(file, expr, fields);
    const val = lowerDesignValue(expr);
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string')
      rec[field] = val;
  }
  return rec;
};

const lookupRecordScalar = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  target: string,
  design: string,
  field: string,
): StructureParamValue | undefined => {
  const recVal = (
    units.get(target)?.records?.[design]?.value as Record<string, unknown> | undefined
  )?.[field];
  return typeof recVal === 'string' || typeof recVal === 'number' || typeof recVal === 'boolean'
    ? recVal
    : undefined;
};

const createDesignScope = (
  file: string,
  unit: StructureSourceUnit,
  designs: DesignMap,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
  mark: MarkImport,
): DesignScope => {
  const imports = new Map(unit.imports.map(({ alias, path }) => [alias, path]));
  return {
    file,
    block(state) {
      const [alias, id, extra] = state.block.split('.');
      if (!id) return state;
      const spec = imports.get(alias!);
      const record = spec && units.get(relative(file, spec))?.records?.[id];
      if (extra || !record || record.schema !== 'block')
        throw new StructureInputError({
          code: 'structure.syntax',
          file,
          span: unit.imports.find((i) => i.alias === alias)?.pathSpan,
          expected: 'imported block',
          actual: state.block,
        });
      mark(file, alias!);
      return { ...state, block: record.value.palette_key ?? id };
    },
    lookup(ref, expected = 'known design field') {
      const { alias, design, field, span } = ref;
      const spec = imports.get(alias);
      const target = spec === undefined ? undefined : relative(file, spec);
      const value =
        target === undefined
          ? undefined
          : (designs.get(target)?.[design]?.[field] ??
            lookupRecordScalar(units, target, design, field));
      if (value === undefined) return failAst(file, span, expected, `${alias}.${design}.${field}`);
      mark(file, alias);
      return value;
    },
  };
};

const resolveMat = (
  scope: DesignScope,
  key: string,
  entry: string | StructureDesignRef,
): string => {
  if (typeof entry === 'string') return entry;
  const value = scope.lookup(entry);
  if (typeof value !== 'string')
    return failAst(scope.file, entry.span, `material for ${key}`, String(value));
  return value;
};

const resolveMats = <K extends string, T extends MaterialFields<K, StructureDesignRef>>(
  scope: DesignScope,
  fields: T,
  keys: readonly K[],
): Omit<T, K> & MaterialFields<K> => {
  const materials: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const entry = fields[key];
    if (entry !== undefined) materials[key] = resolveMat(scope, key, entry);
  }
  return { ...fields, ...materials };
};

const resolvePalette = (
  unit: StructureSourceUnit,
  scope: DesignScope,
): ResolvedStructureUnit['palette'] => {
  const out: Record<string, StructurePaletteEntry> = {};
  for (const [key, entry] of Object.entries(unit.palette)) {
    if (entry.kind === 'design-ref') {
      const block = resolveMat(scope, key, entry);
      if (!/^[a-z][a-z0-9_]*$/u.test(block))
        return failAst(scope.file, entry.span, 'block reference', block);
      out[key] = { kind: 'block', state: { block } };
    } else if (entry.kind === 'mix') {
      out[key] = {
        kind: 'mix',
        entries: entry.entries.map(({ state, weight }) => ({ state: scope.block(state), weight })),
      };
    } else if (entry.kind === 'asset') {
      out[key] = { ...entry, fallback: scope.block(entry.fallback) };
    } else {
      out[key] = { kind: 'block', state: scope.block(entry.state) };
    }
  }
  return out;
};

const resolveRoofOp = (
  scope: DesignScope,
  op: Extract<StructureSourceOp, { op: 'roof' }>,
): StructureOp => {
  const { dormers, chimneys, ...roof } = op;
  const style =
    typeof op.style === 'string'
      ? op.style
      : assertClosedChoice(
          String(scope.lookup(op.style, 'Invalid resolved roof style')),
          ROOF_STYLES,
          scope.file,
          op.style.span,
          'Invalid resolved roof style',
          failAst,
        );
  return {
    ...resolveMats(scope, roof, OPTIONAL_ROOF_MATERIALS),
    style,
    stair: resolveMat(scope, 'stair', op.stair),
    ridge: resolveMat(scope, 'ridge', op.ridge),
    ...(dormers && { dormers: dormers.map((d) => resolveMats(scope, d, ['windowBlock'])) }),
    ...(chimneys && {
      chimneys: chimneys.map((c) => ({ ...c, block: resolveMat(scope, 'block', c.block) })),
    }),
  };
};

const resolveOps = (
  ops: readonly StructureSourceOp[],
  scope: DesignScope,
): readonly StructureOp[] =>
  ops.map((op): StructureOp => {
    if (op.op === 'floor' || op.op === 'repeat' || op.op === 'mirror')
      return { ...op, ops: resolveOps(op.ops, scope) };
    if (op.op === 'room') return resolveMats(scope, op, ROOM_MATERIALS);
    if (op.op === 'facade')
      return { ...op, openings: op.openings.map((o) => resolveMats(scope, o, OPENING_MATERIALS)) };
    if ('block' in op) return { ...op, block: resolveMat(scope, 'block', op.block) };
    return op.op === 'roof' ? resolveRoofOp(scope, op) : op;
  });

const resolveStructureUnitDesigns = (
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
): ResolvedStructureDesigns => {
  const usedImports = new Map<string, Set<string>>();
  const mark: MarkImport = (owner, alias) => {
    const set = usedImports.get(owner) ?? new Set<string>();
    set.add(alias);
    usedImports.set(owner, set);
  };
  const resolvedAst = resolveCrossModuleDesignGraph(units, relative, mark, (f, d, c, span) =>
    failAst(f, span, `passing design check "${d}.${c}"`, 'failed'),
  );
  const designs = new Map<string, Designs>();
  for (const [file, rawDesigns] of resolvedAst) {
    const out: Record<string, Fields> = Object.create(null);
    for (const [name, fields] of Object.entries(rawDesigns)) out[name] = lowerFields(file, fields);
    designs.set(file, out);
  }
  const next = new Map<string, ResolvedStructureUnit>();
  for (const [file, unit] of units) {
    const scope = createDesignScope(file, unit, designs, units, relative, mark);
    const params: Record<string, StructureParamValue> = {};
    for (const [name, value] of Object.entries(unit.params))
      params[name] = typeof value === 'object' ? scope.lookup(value) : value;
    next.set(file, {
      ...unit,
      params,
      palette: resolvePalette(unit, scope),
      ops: resolveOps(unit.ops, scope),
      prefabs: unit.prefabs.map((p) => ({ ...p, ops: resolveOps(p.ops, scope) })),
    });
  }
  return { units: next, designs, usedImports };
};

// --- Post-eval block connection, opening & room enclosure solver ---

interface SolverPaletteEntry {
  readonly name: string;
  readonly sourceNamespace: BlockState['sourceNamespace'];
  readonly properties: Readonly<Record<string, string>>;
  readonly facing: CardinalFacing;
  readonly half: string;
  readonly descriptor: BlockDescriptor;
}

const paletteAt = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  [w, h, d]: IntVec3,
  x: number,
  y: number,
  z: number,
): SolverPaletteEntry | null => {
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const idx = voxels[(y * d + z) * w + x]!;
  return idx > 0 ? palette[idx]! : null;
};

const isDiffStair = (nb: SolverPaletteEntry | null, facing: CardinalFacing, half: string) =>
  !nb || nb.descriptor.shape !== 'stair' || nb.half !== half || nb.facing !== facing;

const stairNbFacing = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  dir: CardinalFacing,
  half: string,
): CardinalFacing | null => {
  const [dx, , dz] = CUBE_FACE_FRAMES[dir].normal;
  const nb = paletteAt(voxels, palette, size, x + dx, y, z + dz);
  return nb && nb.descriptor.shape === 'stair' && nb.half === half ? nb.facing : null;
};

const isDiffOrCoveredStair = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  half: string,
): boolean => {
  if (isDiffStair(paletteAt(voxels, palette, size, x, y, z), facing, half)) return true;
  if (half !== 'bottom') return false;
  const above = paletteAt(voxels, palette, size, x, y + 1, z);
  return Boolean(
    above && (above.descriptor.shape === 'stair' || above.descriptor.shape === 'slab'),
  );
};

const resolveStairShape = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  half: string,
): 'straight' | 'inner_left' | 'inner_right' | 'outer_left' | 'outer_right' => {
  const [left, right] = [TURN_LEFT[facing], TURN_RIGHT[facing]];
  const front = stairNbFacing(voxels, palette, size, x, y, z, OPPOSITE[facing], half);
  if (front === left || front === right) {
    const [dx, , dz] = CUBE_FACE_FRAMES[front].normal;
    return isDiffOrCoveredStair(voxels, palette, size, x + dx, y, z + dz, facing, half)
      ? front === left
        ? 'inner_left'
        : 'inner_right'
      : 'straight';
  }
  const back = stairNbFacing(voxels, palette, size, x, y, z, facing, half);
  if (back !== left && back !== right) return 'straight';
  const [dx, , dz] = CUBE_FACE_FRAMES[OPPOSITE[back]].normal;
  if (!isDiffStair(paletteAt(voxels, palette, size, x + dx, y, z + dz), facing, half))
    return 'straight';
  return back === left ? 'outer_left' : 'outer_right';
};

type ConnShape = 'fence' | 'wall' | 'pane';

const connMatches = (shape: ConnShape, nb: SolverPaletteEntry | null): boolean => {
  if (!nb) return false;
  const desc = nb.descriptor;
  if (desc.solidOpaque || desc.shape === shape) return true;
  if (shape === 'wall') return desc.shape === 'pane';
  return shape === 'pane' && desc.material === 'glass' && desc.shape === 'full';
};

const connArmVal = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  entry: SolverPaletteEntry,
  shape: ConnShape,
  aboveSolid: boolean,
  dir: CardinalFacing,
): string => {
  if (entry.properties[dir] !== undefined) return entry.properties[dir]!;
  const [dx, , dz] = CUBE_FACE_FRAMES[dir].normal;
  const ok = connMatches(shape, paletteAt(voxels, palette, size, x + dx, y, z + dz));
  return shape !== 'wall' ? String(ok) : ok ? (aboveSolid ? 'tall' : 'low') : 'none';
};

const resolveConnState = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  entry: SolverPaletteEntry,
  shape: ConnShape,
): BlockState => {
  const aboveSolid = shape === 'wall' && paletteAt(voxels, palette, size, x, y + 1, z) !== null;
  const arm = (dir: CardinalFacing) =>
    connArmVal(voxels, palette, size, x, y, z, entry, shape, aboveSolid, dir);
  const [north, east, south, west] = [arm('north'), arm('east'), arm('south'), arm('west')];
  const properties = { ...entry.properties, north, east, south, west };
  if (shape !== 'wall')
    return toBlockState({ name: entry.name, properties }, entry.sourceNamespace);
  const on = (v: string) => v === 'low' || v === 'tall';
  const straight = on(north) === on(south) && on(east) === on(west) && on(north) !== on(east);
  const up = entry.properties.up ?? String(aboveSolid || !straight);
  return toBlockState(
    { name: entry.name, properties: { ...properties, up } },
    entry.sourceNamespace,
  );
};

const solverShapeOf = (entry: SolverPaletteEntry | null): 'stair' | ConnShape | null => {
  if (!entry) return null;
  const { shape } = entry.descriptor;
  if (shape === 'stair')
    return entry.properties.shape && entry.properties.shape !== 'straight' ? null : shape;
  return shape === 'fence' || shape === 'wall' || shape === 'pane' ? shape : null;
};

const solveBlockConnections = (
  blocks: BlockCatalog,
  voxels: Int32Array,
  states: GridState[],
  stateToIdx: Map<string, number>,
  size: IntVec3,
): void => {
  const palette = states.map((raw, idx): SolverPaletteEntry | null => {
    if (idx === 0) return null;
    const { name, properties } = stateParts(raw);
    return {
      name,
      sourceNamespace: raw.sourceNamespace,
      properties,
      facing: readFacing(properties),
      half: properties.half ?? 'bottom',
      descriptor: describeBlockState(raw),
    };
  });
  if (!palette.some(solverShapeOf)) return;
  const [w, , d] = size;
  const orig = voxels.slice();
  for (let idx = 0; idx < orig.length; idx += 1) {
    const v = orig[idx]!;
    const entry = v > 0 ? palette[v]! : null;
    const shape = solverShapeOf(entry);
    if (!entry || !shape) continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const next =
      shape === 'stair'
        ? toBlockState(
            {
              name: entry.name,
              properties: {
                ...entry.properties,
                facing: entry.facing,
                half: entry.half,
                shape: resolveStairShape(orig, palette, size, x, y, z, entry.facing, entry.half),
              },
            },
            entry.sourceNamespace,
          )
        : resolveConnState(orig, palette, size, x, y, z, entry, shape);
    voxels[idx] = internGridState(blocks, states, stateToIdx, next);
  }
};

const resolveOpeningConnections = (
  openings: readonly StructureOpeningMeta[],
  rooms: readonly StructureRoomMeta[],
): readonly StructureOpeningMeta[] =>
  openings.map((opening) => {
    if (opening.kind === 'window' || opening.kind === 'bay_window' || opening.connectsRooms)
      return opening;
    const [dx, , dz] = CUBE_FACE_FRAMES[opening.wall].normal;
    const [px, py, pz] = [
      Math.floor((opening.from[0] + opening.to[0]) / 2) + dx,
      opening.from[1],
      Math.floor((opening.from[2] + opening.to[2]) / 2) + dz,
    ];
    const other = rooms.find(
      (room) => room.name !== opening.room && classifyRoomCell(room, px, py, pz) !== 'outside',
    );
    return other ? { ...opening, connectsRooms: [opening.room, other.name] } : opening;
  });

const isRoomEnclosed = (
  room: StructureRoomMeta,
  voxels: Int32Array,
  [w, h, d]: IntVec3,
): boolean => {
  if (room.kind === 'courtyard') return false;
  let [covered, total] = [0, 0];
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
      if (classifyFootprintCell(x, z, room.from, room.to, room.shape) !== 'interior') continue;
      total += 1;
      for (let y = room.to[1]; y < h; y += 1) {
        if (voxels[(y * d + z) * w + x]! > 0) {
          covered += 1;
          break;
        }
      }
    }
  }
  return total > 0 && covered / total >= 0.85;
};

// --- Structure evaluation ---

const STRUCTURE_OP_HANDLERS: Readonly<Record<StructureOp['op'], StructureOpHandler>> =
  Object.freeze({
    ...CORE_OP_HANDLERS,
    ...ARCH_OP_HANDLERS,
  });

const dispatchOp: StructureOpHandler = (ctx, op) => STRUCTURE_OP_HANDLERS[op.op](ctx, op);

const assertExitCellValid = (
  rootPath: string,
  state: EvalState,
  upperRooms: readonly StructureRoomMeta[],
  yTo: number,
  [tx, ty, tz]: readonly [number, number, number],
): void => {
  const [w, h, d] = state.size;
  if (tx < 0 || tx >= w || ty < 1 || ty + 1 >= h || tz < 0 || tz >= d)
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) out of bounds`,
    );
  const inUpper = upperRooms.some(
    (r) =>
      tx > r.from[0] &&
      tx < r.to[0] &&
      tz > r.from[2] &&
      tz < r.to[2] &&
      (r.shape !== 'octagon' ||
        (!isOctagonOutside(tx, tz, r.from, r.to) && !isOctagonPerimeter(tx, tz, r.from, r.to))),
  );
  if (!inUpper)
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) outside upper room interior bounds (${upperRooms.map((r) => r.name).join(', ')})`,
    );
  const feet = evaluationBlockAt(state, tx, ty, tz);
  if (!hasStandSupport(evaluationBlockAt(state, tx, yTo, tz), feet))
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) missing floor below at y=${yTo}`,
    );
  const obs = bodyObstruction(feet, evaluationBlockAt(state, tx, ty + 1, tz));
  if (obs !== undefined)
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) headroom blocked by ${state.states[voxelAt(state, tx, ty + obs, tz)]!.block}`,
    );
};

const collectProtectedAir = (state: EvalState): readonly number[] => {
  const out: number[] = [];
  for (let i = 0; i < state.voxels.length; i += 1)
    if (state.carvedAir[i] || state.protectedAir[i]) out.push(i);
  return out;
};

const attachGridExtras = (
  baseGrid: StructureGrid,
  stairs: readonly StructureStairMeta[],
  state: EvalState,
  originY: number,
  root: ResolvedStructureUnit,
): StructureGrid => {
  const hasTreeGeom = state.treeLimbs.length > 0 || state.crownLobes.length > 0;
  const treeHierarchy = hasTreeGeom
    ? buildTreeHierarchy(state.seed, state.treeLimbs, state.crownLobes)
    : undefined;
  const protectedAirIndices = hasTreeGeom ? collectProtectedAir(state) : [];
  return {
    ...baseGrid,
    ...(state.nbtSuspensions.length ? { nbtSuspensions: state.nbtSuspensions } : {}),
    ...(originY < 0 ? { originY } : {}),
    ...(state.catalog.building(root.traits.tags).policy?.stamp === 'tree'
      ? { auditProfile: 'tree' as const }
      : {}),
    ...(stairs.length > 0 ? { stairs } : {}),
    ...(state.intentionalBreaches.length > 0
      ? { intentionalBreaches: state.intentionalBreaches }
      : {}),
    ...(state.chimneyTops.length > 0 ? { chimneyTops: state.chimneyTops } : {}),
    ...(state.crownLobes.length > 0 ? { crownLobes: state.crownLobes } : {}),
    ...(treeHierarchy ? { treeHierarchy } : {}),
    ...(protectedAirIndices.length > 0 ? { protectedAirIndices } : {}),
  };
};

const finalizeEvalResult = (
  rootPath: string,
  root: ResolvedStructureUnit,
  state: EvalState,
  originY: number,
): EvaluatedStructureResult => {
  solveBlockConnections(
    state.catalog.blocks,
    state.voxels,
    state.states,
    state.stateToIdx,
    state.size,
  );
  const rooms = [...state.rooms.values()].map((r) => ({
    ...r,
    enclosed: isRoomEnclosed(r, state.voxels, state.size),
  }));
  const openings = resolveOpeningConnections(state.openingPlan.committed, rooms);
  const stairs = getStairMetas(state);
  for (const stair of stairs) {
    const upperRooms = rooms.filter((r) => r.from[1] <= stair.yTo && r.to[1] > stair.yTo);
    if (upperRooms.length > 0)
      for (const cell of stair.exitCells)
        assertExitCellValid(rootPath, state, upperRooms, stair.yTo, cell);
  }
  const interiors =
    state.interiorSpecs.length > 0
      ? compileEvaluatedInteriors(state, state.interiorSpecs, rooms, openings, stairs)
      : [];
  verifyReachableHygiene(state);
  const baseGrid = finalizeEvaluatedGrid(
    root,
    state,
    rooms,
    openings,
    interiors.length > 0 ? interiors : undefined,
  );
  return {
    unit: root,
    grid: attachGridExtras(baseGrid, stairs, state, originY, root),
    prefabUses: state.prefabUses,
  };
};

const applyRootStyle = (state: EvalState, rootPath: string, styleRef: string): void => {
  const [alias, id] = styleRef.split('.');
  const imp = state.units.get(rootPath)!.imports.find((i) => i.alias === alias);
  const rec = imp && state.units.get(state.relative(rootPath, imp.path))?.records?.[id!];
  if (!imp || rec?.schema !== 'structure_style')
    return failEval(rootPath, 'structure.unknown-style', 'Unknown structure style ' + styleRef);
  state.usedImports.get(rootPath)?.add(imp.alias);
  state.catalog = {
    ...state.catalog,
    defaultInterior: rec.value.architecture,
    trim: { ...state.catalog.trim, defaultArch: rec.value.trim_profile },
  };
};

const evaluateResolvedStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  { units: resolvedUnits, usedImports: designUsedImports }: ResolvedStructureDesigns,
  relative: (owner: string, specifier: string) => string,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): EvaluatedStructureResult => {
  const root = resolvedUnits.get(rootPath)!;
  let originY = root.originY ?? 0;
  for (const op of root.ops)
    if (op.op === 'floor')
      originY = Math.min(originY, evaluateScalarInt(op.y, root.params, rootPath));
  const state = createEvalState(
    catalog,
    rootPath,
    resolvedUnits,
    relative,
    evaluatedGridCache,
    originY,
  );
  for (const [owner, aliases] of designUsedImports) {
    const target = state.usedImports.get(owner);
    if (target) for (const a of aliases) target.add(a);
  }
  if (root.style) applyRootStyle(state, rootPath, root.style);
  const rootFrame =
    originY < 0 ? { ...IDENTITY_FRAME, offset: [0, -originY, 0] as const } : IDENTITY_FRAME;
  const rootCtx = createOpContext(state, rootPath, rootFrame, 0, dispatchOp);
  for (const op of root.ops) rootCtx.evalOp(op);
  return finalizeEvalResult(rootPath, root, state, originY);
};

export const evaluateStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): EvaluatedStructureResult => {
  const cache = readonlyCache(evaluatedGridCache, (result) => [result.grid.voxels]);
  const cached = cache.get(rootPath);
  if (cached) return cached;
  const result = evaluateResolvedStructure(
    catalog,
    rootPath,
    resolveStructureUnitDesigns(units, relative),
    relative,
    evaluatedGridCache,
  );
  if (evaluatedGridCache) cache.set(rootPath, deepFreeze(result));
  return result;
};

// --- Top-level compilation, design variants & cut bands ---

const makeStubBone = (id: string, parentId: string | null): BoneNode => {
  const bone: BoneNode = {
    id,
    kind: 'bone',
    name: id,
    parentId,
    transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], pivot: [0, 0, 0] },
    visible: true,
    canonicalFrame: {
      origin: [0, 0, 0],
      xAxis: [1, 0, 0],
      yAxis: [0, 1, 0],
      zAxis: [0, 0, 1],
      determinant: 1,
      rotation: [0, 0, 0],
    },
  };
  sealCanonicalBoneFrame(bone);
  return bone;
};

const buildStubStructureDocument = (
  grid: StructureGrid,
  customModels: Readonly<Record<string, CompiledModel>>,
): ProjectDocument => {
  const textures: Record<string, TextureAsset> = {};
  const seenModels = new Set<CompiledModel>();
  for (const cp of grid.customPlacements) {
    const model = customModels[cp.assetAlias];
    if (!model || seenModels.has(model)) continue;
    seenModels.add(model);
    for (const [tid, tex] of Object.entries(model.textures)) {
      const newId = `c_${tid}`;
      if (!textures[newId]) textures[newId] = { ...tex, id: newId };
    }
  }
  const nodes: Record<string, SceneNode> = {
    root: makeStubBone('root', null),
    exterior: makeStubBone('exterior', 'root'),
    interior: makeStubBone('interior', 'root'),
    custom: makeStubBone('custom', 'root'),
  };
  const doc = createProjectDocument({
    id: grid.id,
    name: grid.id,
    revision: 'structure-1',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  doc.settings.forward = 'north';
  doc.settings.textureResolution = { width: 64, height: 64 };
  doc.scene = { roots: ['root'], nodes };
  doc.textures = textures;
  return doc;
};

const requireStructureEntry = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
): StructureSourceUnit => {
  const root = units.get(rootPath);
  if (!root || root.kind !== 'structure' || root.size === null)
    throw new StructureInputError({
      code: 'structure.entry',
      file: rootPath,
      pointer: 'structure',
      expected: 'structure entry with size and operations',
      actual: root?.kind ?? 'missing',
    });
  return root;
};

const compileEvaluatedStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  root: StructureSourceUnit,
  { grid, prefabUses }: EvaluatedStructureResult,
  customModels: Readonly<Record<string, CompiledModel>>,
  evaluateAudit: StructureAuditEvaluator,
  resolveHooks?: (grid: StructureGrid) => HooksDocument | undefined,
  tileTextureCache?: Map<string, TextureAsset>,
  profileId = rootPath,
  measureProp: ReturnType<typeof createPropMeasure> = createPropMeasure(),
): StructureProduct => {
  const gridHooks = resolveSocketAnchors(grid, mergeInteriorHooks(grid, resolveHooks?.(grid)));
  const hooks = toStructureFrame(grid, gridHooks);
  const descriptors = grid.states.map(describeBlockState);
  const { lighting, lights } = computeStructureLighting(
    grid,
    descriptors,
    collectEmissiveAliases(customModels),
  );
  const surfaceCatalog = { id: rootPath, surfaces: catalog.surfaces };
  const options = { descriptors, tileTextureCache };
  const bakedMesh = buildStructureBakedMesh(surfaceCatalog, grid, lighting, customModels, options);
  const lodLevels = buildStructureLodLevels(surfaceCatalog, grid, lighting, customModels, options);
  const playableMeta = buildPlayableStructureMeta(surfaceCatalog, grid, lights, descriptors);
  return {
    id: root.id,
    assetProfile: buildAssetProfile(
      profileId,
      root.traits,
      {
        kind: 'structure',
        mesh: bakedMesh,
        models: customModels,
        measure: measureProp,
        file: rootPath,
      },
      hooks,
    ),
    surfaces: catalog.surfaces,
    grid,
    customModels,
    blocks: catalog.blocks,
    gridHooks,
    lighting,
    bakedMesh,
    lodLevels,
    playableMeta,
    ...(hasHooksContent(hooks) ? { hooks } : {}),
    document: buildStubStructureDocument(grid, customModels),
    audit: evaluateAudit(grid, prefabUses, lighting, bakedMesh, playableMeta.lights),
    ...(grid.interiors?.length ? { interiorAudits: grid.interiors.map((i) => i.audit) } : {}),
  };
};

export const compileStructureUnits = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
  evaluateAudit: StructureAuditEvaluator,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  resolveHooks?: (grid: StructureGrid) => HooksDocument | undefined,
  tileTextureCache?: Map<string, TextureAsset>,
  profileId = rootPath,
  measureProp: ReturnType<typeof createPropMeasure> = createPropMeasure(),
): StructureProduct => {
  const root = requireStructureEntry(rootPath, units);
  return compileEvaluatedStructure(
    catalog,
    rootPath,
    root,
    evaluateStructure(catalog, rootPath, units, relative, evaluatedGridCache),
    customModels,
    evaluateAudit,
    resolveHooks,
    tileTextureCache,
    profileId,
    measureProp,
  );
};

const buildVariantUnit = (
  rootPath: string,
  resolvedRoot: ResolvedStructureUnit,
  designs: Designs,
  name: string,
): ResolvedStructureUnit => {
  const design =
    designs[name] ?? failEval(rootPath, 'structure.syntax', `unknown design "${name}"`);
  for (const [field, value] of Object.entries(design)) {
    const base = resolvedRoot.params[field];
    if (base === undefined)
      failEval(rootPath, 'structure.syntax', `design "${name}.${field}" names no param`);
    if (typeof base !== typeof value)
      failEval(
        rootPath,
        'structure.syntax',
        `design "${name}.${field}" is ${typeof value}, param is ${typeof base}`,
      );
  }
  const params: Record<string, StructureParamValue> = {};
  for (const key of Object.keys(resolvedRoot.params)) {
    const override = design[key];
    const source = resolvedRoot.paramSources?.[key];
    params[key] =
      override !== undefined
        ? override
        : source !== undefined
          ? evaluateScalarExpr(source, params, rootPath, 'params')
          : resolvedRoot.params[key]!;
  }
  return { ...resolvedRoot, params };
};

function* designVariants(
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
): IterableIterator<readonly [string, ResolvedStructureDesigns]> {
  const root = units.get(rootPath);
  const names = root ? Object.keys(root.rawDesigns ?? {}) : [];
  if (!root || names.length === 0) return;
  const resolved = resolveStructureUnitDesigns(units, relative);
  const resolvedRoot = resolved.units.get(rootPath)!;
  const designs =
    resolved.designs.get(rootPath) ??
    failEval(rootPath, 'structure.syntax', 'missing resolved designs');
  const batch = { ...resolved, units: new Map(resolved.units) };
  for (const name of names) {
    batch.units.set(rootPath, buildVariantUnit(rootPath, resolvedRoot, designs, name));
    yield [name, batch];
  }
}

export const compileStructureDesignVariants = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
  evaluateAudit: StructureAuditEvaluator,
  resolveHooks?: (grid: StructureGrid) => HooksDocument | undefined,
  tileTextureCache?: Map<string, TextureAsset>,
  profileId = rootPath,
  measureProp: ReturnType<typeof createPropMeasure> = createPropMeasure(),
): ReadonlyMap<string, StructureProduct> => {
  const out = new Map<string, StructureProduct>();
  for (const [designName, variant] of designVariants(rootPath, units, relative)) {
    out.set(
      designName,
      compileEvaluatedStructure(
        catalog,
        rootPath,
        requireStructureEntry(rootPath, variant.units),
        evaluateResolvedStructure(catalog, rootPath, variant, relative),
        customModels,
        evaluateAudit,
        resolveHooks,
        tileTextureCache,
        `${profileId}#${designName}`,
        measureProp,
      ),
    );
  }
  return out;
};

export const evaluateStructureDesigns = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
): ReadonlyMap<string, EvaluatedStructureResult> => {
  const results = new Map<string, EvaluatedStructureResult>();
  for (const [name, variant] of designVariants(rootPath, units, relative))
    results.set(name, evaluateResolvedStructure(catalog, rootPath, variant, relative));
  return results;
};

export const collectStructureCutBands = (
  floors: readonly StructureFloorMeta[],
  height: number,
): readonly { readonly label: string; readonly cutY: number }[] => {
  const byY = new Map<number, string[]>();
  const addBand = (cutY: number, label: string) => {
    const bucket = byY.get(cutY);
    if (!bucket) byY.set(cutY, [label]);
    else if (bucket.length < 2 && !bucket.includes(label)) bucket.push(label);
  };
  for (const floor of floors) {
    const cutY = Math.min(
      height,
      floor.y + Math.min(3, Math.max(2, Math.floor(floor.height * 0.75))),
    );
    addBand(cutY, (floor.name.split('.').pop() ?? floor.name).toUpperCase());
  }
  if (byY.size === 0) for (let y = 4; y < height; y += 5) addBand(y, 'BAND');
  const cuts = [...byY.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 3)
    .map(([cutY, names]) => ({ label: `${names.join('+')} (Y<${cutY})`, cutY }));
  if (cuts.length === 0 || cuts[cuts.length - 1]!.cutY < height)
    cuts.push({ label: `ROOF (Y<${height})`, cutY: height });
  return cuts;
};
