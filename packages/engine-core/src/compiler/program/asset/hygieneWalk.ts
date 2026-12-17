import { previewCameraAliases } from '../../../project/directory/previewDecl';
import { isFillToneProperty } from './texture/inline';
import { directNames } from './imports';
import type { AssetDeclaration, AssetQualifiedName } from '../../../project/program/asset/contract';
import type {
  ProgramChartStatement,
  ProgramExpr,
  ProgramProperty,
  SourceTexture,
  SourceStatement,
} from '../../../project/program/syntax/contract';
import type { WorkspaceCompilationFile } from '../../../project/workspace/closure';
import { parseHooksSource } from '../../../hooks/parse';
import { collectUsedHookAliases } from '../../../hooks/resolve';

export const declarationKey = (
  fileKey: string,
  kind: AssetDeclaration['kind'],
  id: string,
): string => [fileKey, kind, id].join('\u0000');

interface FileRefSet {
  readonly direct: ReadonlySet<string>;
  readonly aliases: Set<string>;
  readonly dependencies: Set<string>;
  readonly localKey: string;
  readonly symbols: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly fileImports: ReadonlyMap<string, string>;
}

const noop = (): void => {};

const dottedName = (expr: ProgramExpr): string | null => {
  if (expr.kind === 'name') return expr.value;
  if (expr.kind !== 'member') return null;
  const obj = dottedName(expr.object);
  return obj === null ? null : obj + '.' + expr.member;
};

const recordDottedRef = (name: string, refs: FileRefSet): void => {
  const [head = '', member] = name.split('.', 2);
  if (member === undefined) return;
  const target = refs.fileImports.get(head);
  if (target !== undefined) refs.aliases.add(head);
  const id = target === undefined || refs.direct.has(head) ? head : member;
  const key = id && refs.symbols.get(target ?? refs.localKey)?.get(id);
  if (key) refs.dependencies.add(key);
};

type ExprWalker = (expr: ProgramExpr, refs: FileRefSet) => void;

const exprWalker =
  <K extends ProgramExpr['kind']>(
    walk: (expr: Extract<ProgramExpr, { readonly kind: K }>, refs: FileRefSet) => void,
  ): ExprWalker =>
  (expr, refs) =>
    walk(expr as Extract<ProgramExpr, { readonly kind: K }>, refs);

const walkNameOrMember = (
  expr: Extract<ProgramExpr, { readonly kind: 'name' | 'member' }>,
  refs: FileRefSet,
): void => {
  const dotted = dottedName(expr);
  if (dotted !== null) recordDottedRef(dotted, refs);
  if (expr.kind === 'member') walkExpr(expr.object, refs);
};

const EXPR_WALKERS: Readonly<Record<ProgramExpr['kind'], ExprWalker>> = {
  number: noop,
  string: noop,
  boolean: noop,
  color: noop,
  name: exprWalker<'name'>(walkNameOrMember),
  member: exprWalker<'member'>(walkNameOrMember),
  unary: exprWalker<'unary'>((expr, refs) => walkExpr(expr.operand, refs)),
  binary: exprWalker<'binary'>((expr, refs) => {
    walkExpr(expr.left, refs);
    walkExpr(expr.right, refs);
  }),
  vector: exprWalker<'vector'>((expr, refs) => {
    for (const item of expr.values) walkExpr(item, refs);
  }),
  call: exprWalker<'call'>((expr, refs) => {
    for (const arg of expr.args) walkExpr(arg, refs);
  }),
};

const walkExpr = (expr: ProgramExpr | null | undefined, refs: FileRefSet): void => {
  if (!expr) return;
  EXPR_WALKERS[expr.kind](expr, refs);
};

const walkPair = (
  pair: readonly [ProgramExpr, ProgramExpr] | null | undefined,
  refs: FileRefSet,
): void => {
  if (!pair) return;
  walkExpr(pair[0], refs);
  walkExpr(pair[1], refs);
};

const walkQName = (
  qname: AssetQualifiedName | null | undefined,
  refs: FileRefSet,
): string | undefined => {
  if (!qname) return;
  const alias = qname.segments[0]!;
  if (qname.segments.length === 1 && !refs.direct.has(alias)) return refs.localKey;
  const target = refs.fileImports.get(alias);
  if (target !== undefined) refs.aliases.add(alias);
  return target;
};

const walkProps = (props: readonly ProgramProperty[], refs: FileRefSet): void => {
  for (const prop of props) walkExpr(prop.value, refs);
};

type ChartStmtWalker = (stmt: ProgramChartStatement, refs: FileRefSet) => void;

const chartWalker =
  <K extends ProgramChartStatement['kind']>(
    walk: (stmt: Extract<ProgramChartStatement, { readonly kind: K }>, refs: FileRefSet) => void,
  ): ChartStmtWalker =>
  (stmt, refs) =>
    walk(stmt as Extract<ProgramChartStatement, { readonly kind: K }>, refs);

const walkChartStmts = (
  body: {
    readonly kind: 'face' | 'style' | 'chart';
    readonly statements: readonly ProgramChartStatement[];
  },
  refs: FileRefSet,
): void => {
  for (const stmt of body.statements)
    if (!isFillToneProperty(body.kind, stmt)) CHART_STMT_WALKERS[stmt.kind](stmt, refs);
};

const CHART_STMT_WALKERS: Readonly<Record<ProgramChartStatement['kind'], ChartStmtWalker>> = {
  property: chartWalker<'property'>((stmt, refs) => walkExpr(stmt.value, refs)),
  pattern: chartWalker<'pattern'>((stmt, refs) => {
    for (const prop of stmt.properties)
      if (!isFillToneProperty(stmt.kind, prop)) walkExpr(prop.value, refs);
  }),
  stamp: chartWalker<'stamp'>((stmt, refs) => walkProps(stmt.properties, refs)),
  face: chartWalker<'face'>((stmt, refs) => walkChartStmts(stmt, refs)),
  mask: chartWalker<'mask'>((stmt, refs) => {
    if (stmt.source.kind !== 'qualified-name') return;
    // Surface elaboration inlines the shapes, so only the source retains this edge.
    const file = walkQName(stmt.source, refs);
    if (file === undefined) return;
    const key = refs.symbols.get(file)?.get(stmt.source.segments.at(-1)!);
    if (key) refs.dependencies.add(key);
  }),
};

const walkBody = (
  body: import('../../../project/program/syntax/contract').ChartBody & {
    readonly kind: 'style' | 'chart';
  },
  refs: FileRefSet,
) => {
  const file = walkQName(body.parent, refs);
  if (file && body.parent) {
    const key = refs.symbols.get(file)?.get(body.parent.segments.at(-1)!);
    if (key) refs.dependencies.add(key);
  }
  walkChartStmts(body, refs);
};
type TextureStmtWalker = (stmt: SourceStatement, refs: FileRefSet) => void;

const textureWalker =
  <K extends SourceStatement['kind']>(
    walk: (stmt: Extract<SourceStatement, { readonly kind: K }>, refs: FileRefSet) => void,
  ): TextureStmtWalker =>
  (stmt, refs) =>
    walk(stmt as Extract<SourceStatement, { readonly kind: K }>, refs);

const TEXTURE_STMT_WALKERS: Readonly<Record<SourceStatement['kind'], TextureStmtWalker>> = {
  property: textureWalker<'property'>((stmt, refs) => walkExpr(stmt.value, refs)),
  palette: textureWalker<'palette'>((stmt, refs) => walkProps(stmt.properties, refs)),
  'stamp-decl': textureWalker<'stamp-decl'>((stmt, refs) => {
    if (stmt.source.kind === 'reference') walkQName(stmt.source.target, refs);
  }),
  chart: textureWalker<'chart'>(walkBody),
  grain: textureWalker<'grain'>((stmt, refs) => walkExpr(stmt.seed?.value, refs)),
  tone: noop,
};

const walkTexture = (texture: SourceTexture | null, refs: FileRefSet): void => {
  if (!texture) return;
  for (const stmt of texture.statements) TEXTURE_STMT_WALKERS[stmt.kind](stmt, refs);
};

const walkRigContract = (
  decl: Extract<AssetDeclaration, { readonly kind: 'rig-contract' }>,
  refs: FileRefSet,
): void => {
  walkProps(decl.frame?.properties ?? [], refs);
  for (const j of decl.joints) {
    walkProps(j.frame?.properties ?? [], refs);
    walkPair(j.limits?.pitch, refs);
    walkPair(j.limits?.yaw, refs);
    walkPair(j.limits?.roll, refs);
  }
  for (const ik of decl.ikLimbs) {
    walkExpr(ik.pole, refs);
    walkExpr(ik.ground, refs);
  }
  for (const anchor of decl.anchors) walkExpr(anchor.offset, refs);
  for (const s of decl.sockets) {
    walkQName(s.contract, refs);
    walkProps(s.frame?.properties ?? [], refs);
  }
};

const walkSkeleton = (
  decl: Extract<AssetDeclaration, { readonly kind: 'skeleton' }>,
  refs: FileRefSet,
): void => {
  walkQName(decl.implements, refs);
  for (const b of decl.binds) {
    walkExpr(b.parentOrigin, refs);
    walkProps(b.frame?.properties ?? [], refs);
  }
};

const walkSurfaceContract = (
  decl: Extract<AssetDeclaration, { readonly kind: 'surface-contract' }>,
  refs: FileRefSet,
): void => {
  for (const ch of decl.charts) {
    walkExpr(ch.size, refs);
  }
};

const walkSurface = (
  decl: Extract<AssetDeclaration, { readonly kind: 'surface' }>,
  refs: FileRefSet,
): void => {
  walkQName(decl.contract, refs);
  for (const prop of decl.materialProperties ?? []) walkExpr(prop.value, refs);
  walkTexture(decl.texture, refs);
};

const walkMotionTracks = (
  tracks: Extract<AssetDeclaration, { readonly kind: 'motion' }>['tracks'],
  refs: FileRefSet,
): void => {
  for (const t of tracks) {
    for (const k of t.keyframes) {
      walkExpr(k.time, refs);
      walkExpr(k.value, refs);
      for (const a of k.curve.args) walkExpr(a, refs);
    }
  }
};

const walkMotionWaves = (
  waves: Extract<AssetDeclaration, { readonly kind: 'motion' }>['waves'],
  refs: FileRefSet,
): void => {
  for (const w of waves) {
    walkExpr(w.scale, refs);
    for (const a of w.args) walkExpr(a.value, refs);
  }
};

const walkMotionExtras = (
  decl: Extract<AssetDeclaration, { readonly kind: 'motion' }>,
  refs: FileRefSet,
): void => {
  for (const ik of decl.iks) {
    for (const fl of ik.footLocks) walkPair(fl, refs);
  }
  for (const s of decl.secondaries) walkProps(s.properties, refs);
  for (const c of decl.combatOps) {
    walkProps(c.properties, refs);
    walkPair(c.timeRange, refs);
  }
  for (const cue of decl.cues) {
    walkExpr(cue.time, refs);
    walkExpr(cue.endTime, refs);
    walkProps(cue.payload, refs);
  }
};

const walkPoseKeys = (
  keys: Extract<AssetDeclaration, { readonly kind: 'motion' }>['poseKeys'],
  refs: FileRefSet,
): void => {
  for (const key of keys) {
    walkExpr(key.time, refs);
    for (const arg of key.curve.args) walkExpr(arg, refs);
  }
};

const walkMotion = (
  decl: Extract<AssetDeclaration, { readonly kind: 'motion' }>,
  refs: FileRefSet,
): void => {
  walkQName(decl.rig, refs);
  walkProps(decl.properties, refs);
  walkMotionTracks(decl.tracks, refs);
  walkMotionWaves(decl.waves, refs);
  for (const p of decl.poses) for (const e of p.entries) walkExpr(e.value, refs);
  walkPoseKeys(decl.poseKeys, refs);
  for (const l of decl.layers) {
    walkProps(l.properties, refs);
    walkProps(l.gait?.properties ?? [], refs);
    walkMotionTracks(l.tracks, refs);
    walkMotionWaves(l.waves, refs);
    walkPoseKeys(l.poseKeys, refs);
  }
  for (const exp of decl.expressions ?? []) {
    for (const entry of exp.entries) {
      walkExpr(entry.startTime, refs);
      walkExpr(entry.endTime, refs);
      if (entry.aperture) {
        walkExpr(entry.aperture.close, refs);
        walkExpr(entry.aperture.reopen, refs);
        walkExpr(entry.aperture.stagger, refs);
      }
    }
  }
  walkMotionExtras(decl, refs);
};

const walkAsset = (
  decl: Extract<AssetDeclaration, { readonly kind: 'asset' }>,
  refs: FileRefSet,
): void => {
  walkExpr(decl.settings?.density, refs);
  walkExpr(decl.settings?.crowd, refs);
  walkExpr(decl.settings?.crowdFps, refs);
  walkQName(decl.skeleton, refs);
  for (const m of decl.motions) walkQName(m, refs);
  for (const u of decl.uses) {
    walkQName(u.component, refs);
    for (const p of u.parameterSets) walkExpr(p.value, refs);
  }
  for (const hz of decl.hitzones ?? []) walkExpr(hz.multiplier, refs);
};

const walkGeomStatements = (
  statements: Extract<AssetDeclaration, { readonly kind: 'component' }>['geometry']['statements'],
  refs: FileRefSet,
): void => {
  for (const stmt of statements) {
    if (stmt.kind === 'geometry-property') walkExpr(stmt.value, refs);
    else if (stmt.kind === 'geometry-block') walkGeomStatements(stmt.statements, refs);
  }
};

const walkComponent = (
  decl: Extract<AssetDeclaration, { readonly kind: 'component' }>,
  refs: FileRefSet,
): void => {
  for (const param of decl.parameters) walkExpr(param.defaultValue, refs);
  for (const port of decl.ports) walkQName(port.type, refs);
  for (const sb of decl.socketBindings) walkProps(sb.frame?.properties ?? [], refs);
  walkGeomStatements(decl.geometry.statements, refs);
};

type DeclWalker = (decl: AssetDeclaration, refs: FileRefSet) => void;

const declWalker =
  <K extends AssetDeclaration['kind']>(
    walk: (decl: Extract<AssetDeclaration, { readonly kind: K }>, refs: FileRefSet) => void,
  ): DeclWalker =>
  (decl, refs) =>
    walk(decl as Extract<AssetDeclaration, { readonly kind: K }>, refs);

const DECL_WALKERS: Readonly<Record<AssetDeclaration['kind'], DeclWalker>> = {
  design: declWalker<'design'>((decl, refs) => {
    for (const f of decl.fields) walkExpr(f.value, refs);
    for (const c of decl.checks) walkExpr(c.value, refs);
  }),
  'socket-contract': declWalker<'socket-contract'>((decl, refs) => {
    walkProps(decl.frame?.properties ?? [], refs);
  }),
  'rig-contract': declWalker<'rig-contract'>(walkRigContract),
  skeleton: declWalker<'skeleton'>(walkSkeleton),
  style: declWalker<'style'>(walkBody),
  mask: noop,
  stamp: noop,
  'surface-contract': declWalker<'surface-contract'>(walkSurfaceContract),
  surface: declWalker<'surface'>(walkSurface),
  motion: declWalker<'motion'>(walkMotion),
  asset: declWalker<'asset'>(walkAsset),
  component: declWalker<'component'>(walkComponent),
};

export const collectFileRefs = (
  file: WorkspaceCompilationFile,
  fileImports: ReadonlyMap<string, string>,
  symbols: FileRefSet['symbols'],
  dependencies: Map<string, ReadonlySet<string>>,
): ReadonlySet<string> => {
  const localKey = file.identity.key;
  const direct = directNames(file);
  const aliases = new Set<string>();
  for (const decl of file.unit.declarations) {
    const refs: FileRefSet = {
      direct,
      aliases,
      dependencies: new Set(),
      localKey,
      symbols,
      fileImports,
    };
    DECL_WALKERS[decl.kind](decl, refs);
    if (refs.dependencies.size) {
      dependencies.set(declarationKey(localKey, decl.kind, decl.id), refs.dependencies);
    }
  }
  if (file.unit.kind === 'asset') {
    for (const alias of previewCameraAliases(file.unit.previews)) aliases.add(alias);
    if (file.unit.look.preset.kind === 'design') aliases.add(file.unit.look.preset.alias);
  }
  const hookAliases = collectUsedHookAliases(
    parseHooksSource(file.source, file.identity.path, {
      allowHostStatements: true,
    }).unit,
  );
  for (const alias of hookAliases) {
    if (fileImports.has(alias)) aliases.add(alias);
  }
  return aliases;
};
