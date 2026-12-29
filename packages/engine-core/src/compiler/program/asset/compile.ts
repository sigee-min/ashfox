import { compareText, declFailure } from '@ashfox/internal-contracts';
import { pinDeathAnimationsToGround } from '../../../animation/deathPin';
import { canonicalJsonString } from '../../../canonicalJson';
import { isArmorPieceMetaSchema, validateArmorClearance } from '../../../hooks/armor/contract';
import { parseHooksSource } from '../../../hooks/parse';
import { collectUsedHookAliases } from '../../../hooks/resolve';
import { deepFreeze } from '../../../immutable';
import type { CompiledModel } from '../../../model/compiled';
import { isWeaponMeta } from '../../../model/joint';
import { indexExpressionSlots } from '../../../model/expression';
import type { AssetAuthoringTelemetry, TextureAuthoringTelemetry } from '../../../model/telemetry';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { RawDeclaredOutput } from '../../../project/directory/declarations';
import { defaultLookBlock, type LookBlockSpec } from '../../../project/directory/lookDecl';
import {
  previewCameraAliases,
  type RawDeclaredPreview,
} from '../../../project/directory/previewDecl';
import type {
  AssetDeclaration,
  AssetDiagnostic,
  AssetQualifiedName,
} from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import { DEFAULT_TRAITS, type AssetTraits } from '../../../project/program/syntax/schemas';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorkspaceCompilationClosure,
  WorkspaceCompilationFile,
} from '../../../project/workspace/closure';
import type { AuthoredAssetWorkspace, Sha256Digest } from '../../../project/workspace/contract';
import { errorDiagnostic, type WorkspaceDiagnostic } from '../../../project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
  resolveWorkspaceEntryCompilationFromSnapshot,
  type ResolveWorkspaceEntryOptions,
} from '../../../project/workspace/graph';
import type { AssetSourceReader } from '../../../project/workspace/graphSource';
import type { WorkspaceEntrySelector } from '../../../project/workspace/graph/contract';
import type {
  WorkspaceCompilationSnapshot,
  WorkspaceEntryCompilation,
} from '../../../project/workspace/graph/visit';
import { joinLogicalPath } from '../../../project/workspace/path';
import { sha256Digest } from '../../../provenance/digest';
import { spaceIssue } from './spaces';
import { finalizeCompiledModel, lowerIndexedAssetGeometry } from './geometry';
import { buildAssetHir } from './hir';
import { instantiateAsset } from './instantiate';
import {
  directNames,
  failWithDiagnostics,
  fractionToFloat,
  rootDiagnostic,
  geometryFailureDiagnostic,
  mapWorkspaceDiagnostics,
  rootLocationOf,
  type AssetSymbolId,
  type CompileAssetWorkspaceFailure,
  type InstantiatedAssetIr,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedRigContract,
} from './ir';
import { lowerAssetRigAndMotions } from './rig';
import { planMotionExpressions, validateMotionExpressionRefs } from './rigExpression';
import { lowerAssetTextures } from './texturePlan';
import { isFillToneProperty } from './textureBinding';
import { dottedExprName, exprChildren } from './value';

// ── Reference & hygiene walking ──────────────────────────────────────────────────────────────

const declarationKey = (fileKey: string, kind: AssetDeclaration['kind'], id: string): string =>
  `${fileKey}\u0000${kind}\u0000${id}`;

interface FileRefSet {
  readonly direct: ReadonlySet<string>;
  readonly aliases: Set<string>;
  readonly dependencies: Set<string>;
  readonly localKey: string;
  readonly symbols: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly fileImports: ReadonlyMap<string, string>;
}

const EXPR_KINDS = new Set([
  'number',
  'string',
  'boolean',
  'color',
  'name',
  'member',
  'unary',
  'binary',
  'vector',
  'call',
]);

const recordDottedRef = (name: string, refs: FileRefSet): void => {
  const [head = '', member] = name.split('.', 2);
  if (member === undefined) return;
  const target = refs.fileImports.get(head);
  if (target !== undefined) refs.aliases.add(head);
  const id = target === undefined || refs.direct.has(head) ? head : member;
  const key = id && refs.symbols.get(target ?? refs.localKey)?.get(id);
  if (key) refs.dependencies.add(key);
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

const recordQNameDep = (qname: AssetQualifiedName | null | undefined, refs: FileRefSet): void => {
  const file = walkQName(qname, refs);
  const key =
    file !== undefined && qname ? refs.symbols.get(file)?.get(qname.segments.at(-1)!) : '';
  if (key) refs.dependencies.add(key);
};

/** Pose keys, track bindings and grain recipes can reference module declarations. */
const recordNameDep = (node: Record<string, unknown>, refs: FileRefSet): void => {
  if (node.kind === 'pose-key' && typeof node.poseId === 'string') {
    refs.dependencies.add(declarationKey(refs.localKey, 'pose', node.poseId));
    return;
  }
  if (node.kind === 'track-binding') {
    recordQNameDep(node.tracks as AssetQualifiedName, refs);
    return;
  }
  if (node.kind !== 'grain' && !(node.kind === 'property' && node.name === 'grain')) return;
  const value = node.value as ProgramExpr | undefined;
  if (value?.kind !== 'name') return;
  const segments = value.value.split('.');
  recordQNameDep({ kind: 'qualified-name', segments, span: value.span }, refs);
};

const recordExprDep = (expr: ProgramExpr, refs: FileRefSet): void => {
  if (expr.kind === 'call') {
    const symbols =
      expr.name === 'bind' ? expr.args : expr.name === 'ramp' ? expr.args.slice(1) : [];
    for (const arg of symbols) {
      const name = dottedExprName(arg);
      if (name)
        recordQNameDep({ kind: 'qualified-name', segments: name.split('.'), span: arg.span }, refs);
    }
  } else if (expr.kind === 'name' || expr.kind === 'member') {
    const dotted = dottedExprName(expr);
    if (dotted !== null) recordDottedRef(dotted, refs);
  }
};

const walkAst = (value: unknown, refs: FileRefSet, scope?: unknown): void => {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) if (!isFillToneProperty(scope, item)) walkAst(item, refs);
    return;
  }
  const node = value as Record<string, unknown>;
  const kind = node.kind;
  if (typeof kind === 'string' && EXPR_KINDS.has(kind)) {
    const expr = value as ProgramExpr;
    recordExprDep(expr, refs);
    for (const child of exprChildren(expr)) walkAst(child, refs);
    return;
  }
  if (kind === 'tone' || kind === 'qualified-name') return;
  if (kind === 'mask') {
    const source = node.source as { readonly kind?: string } | undefined;
    if (source?.kind === 'qualified-name') recordQNameDep(source as AssetQualifiedName, refs);
    return;
  }
  if (kind === 'stamp-decl') {
    const source = node.source as { readonly kind?: string; readonly target?: AssetQualifiedName };
    if (source?.kind === 'reference') walkQName(source.target, refs);
    return;
  }
  if (kind === 'style' || kind === 'chart')
    recordQNameDep(node.parent as AssetQualifiedName | null, refs);
  recordNameDep(node, refs);
  for (const key of Object.keys(node)) if (key !== 'span') walkAst(node[key], refs, kind);
};

const declQNames = (decl: AssetDeclaration): readonly (AssetQualifiedName | null | undefined)[] => {
  if (decl.kind === 'rig-contract') return decl.sockets.map((s) => s.contract);
  if (decl.kind === 'skeleton') return [decl.implements];
  if (decl.kind === 'surface') return [decl.contract];
  if (decl.kind === 'motion' || decl.kind === 'pose') return [decl.rig];
  if (decl.kind === 'component') return decl.ports.map((p) => p.type);
  if (decl.kind === 'asset')
    return [
      decl.skeleton,
      ...decl.motions.map((m) => m.binding),
      ...decl.uses.map((u) => u.component),
    ];
  return [];
};

const collectEquipment = (
  file: WorkspaceCompilationFile,
  meta: ReturnType<typeof parseHooksSource>['unit']['meta'],
  armorMetas: ParsedArmorPieceMeta[],
  twoHanded: Map<string, SourceSpan>,
) => {
  for (const decl of meta) {
    if (isWeaponMeta(decl.schema)) {
      const hands = decl.props.find((p) => p.name === 'hands')?.value;
      if (hands?.kind === 'number' && hands.value === 2)
        twoHanded.set(file.identity.key, decl.span);
    }
    if (!isArmorPieceMetaSchema(decl.schema)) continue;
    const strProp = (name: string) => {
      const p = decl.props.find((x) => x.name === name);
      return p?.value.kind === 'string' ? p.value.value : undefined;
    };
    const clearProp = decl.props.find((x) => x.name === 'clearance_u');
    const [rig, slot] = [strProp('rig'), strProp('slot')];
    const clearanceU = clearProp?.value.kind === 'number' ? clearProp.value.value : undefined;
    armorMetas.push({
      fileKey: file.identity.key,
      filePath: file.identity.path,
      ...(decl.target !== undefined ? { target: decl.target } : {}),
      ...(rig !== undefined ? { rig } : {}),
      ...(slot !== undefined ? { slot } : {}),
      ...(clearanceU !== undefined ? { clearanceU } : {}),
      span: { start: decl.span.start, end: decl.span.end },
    });
  }
};

const collectFileRefs = (
  file: WorkspaceCompilationFile,
  fileImports: ReadonlyMap<string, string>,
  symbols: FileRefSet['symbols'],
  dependencies: Map<string, ReadonlySet<string>>,
  armorMetas: ParsedArmorPieceMeta[],
  twoHanded: Map<string, SourceSpan>,
): ReadonlySet<string> => {
  const localKey = file.identity.key;
  const direct = directNames(file);
  const aliases = new Set<string>();
  for (const decl of file.unit.declarations) {
    if (decl.kind === 'mask' || decl.kind === 'stamp') continue;
    const refs: FileRefSet = {
      direct,
      aliases,
      dependencies: new Set(),
      localKey,
      symbols,
      fileImports,
    };
    for (const qname of declQNames(decl)) walkQName(qname, refs);
    walkAst(decl, refs);
    if (refs.dependencies.size)
      dependencies.set(declarationKey(localKey, decl.kind, decl.id), refs.dependencies);
  }
  if (file.unit.kind === 'asset') {
    for (const alias of previewCameraAliases(file.unit.previews)) aliases.add(alias);
    if (file.unit.look.preset.kind === 'design') aliases.add(file.unit.look.preset.alias);
  }
  const parsedHooks = parseHooksSource(file.source, file.identity.path, {
    allowHostStatements: true,
  }).unit;
  for (const alias of collectUsedHookAliases(parsedHooks))
    if (fileImports.has(alias)) aliases.add(alias);
  collectEquipment(file, parsedHooks.meta, armorMetas, twoHanded);
  return aliases;
};

// ── Armor contract validation ────────────────────────────────────────────────────────────────

interface ParsedArmorPieceMeta {
  readonly fileKey: string;
  readonly filePath: string;
  readonly target?: string;
  readonly rig?: string;
  readonly slot?: string;
  readonly clearanceU?: number;
  readonly span: SourceSpan;
}

interface ArmorChecks {
  readonly metas: readonly ParsedArmorPieceMeta[];
  readonly pending: Set<ParsedArmorPieceMeta>;
  readonly out: AssetDiagnostic[];
}

const errorDiag = (
  path: string,
  span: SourceSpan,
  code: string,
  message: string,
): AssetDiagnostic => ({ severity: 'error', path, span, code, message });

const validateArmorSlot = (
  meta: ParsedArmorPieceMeta,
  rig: TypedRigContract,
  out: AssetDiagnostic[],
): void => {
  if (
    meta.slot !== undefined &&
    meta.rig === rig.symbol.name &&
    rig.sockets[meta.slot]?.contract.socketRole !== 'armor'
  )
    out.push(
      errorDiag(
        meta.filePath,
        meta.span,
        'armor.unsupported-slot',
        `Armor slot "${meta.slot}" is not declared on rig contract "${meta.rig}".`,
      ),
    );
};

const checkArmorHostRig = (
  meta: ParsedArmorPieceMeta,
  path: string,
  span: SourceSpan,
  subject: string,
  hostRig: TypedRigContract,
  checks: ArmorChecks,
): void => {
  if (checks.pending.delete(meta)) validateArmorSlot(meta, hostRig, checks.out);
  if (meta.rig !== undefined && meta.rig !== hostRig.symbol.name)
    checks.out.push(
      errorDiag(
        path,
        span,
        'armor.rig-mismatch',
        `${subject} targets rig "${meta.rig}" but host model uses rig "${hostRig.symbol.name}".`,
      ),
    );
};

const checkAssemblyArmor = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  asset: TypedAssetAssembly,
  hostRig: TypedRigContract,
  checks: ArmorChecks,
): void => {
  const { key: rootKey, path: rootPath } = closure.root.identity;
  if (
    !hostRig.anchors.mount ||
    Object.values(hostRig.sockets).some(({ contract }) => contract.socketRole === 'armor')
  )
    for (const meta of checks.metas)
      if (meta.fileKey === rootKey && meta.target === undefined)
        checkArmorHostRig(meta, meta.filePath, meta.span, 'ArmorPieceMeta', hostRig, checks);
  const useByInstance = new Map(asset.uses.map((u) => [u.id, u]));
  for (const conn of asset.connections) {
    if (conn.fromInstance !== 'skeleton') continue;
    const use = useByInstance.get(conn.toInstance);
    const comp = use === undefined ? undefined : hir.components[use.component.key];
    if (!comp) continue;
    for (const meta of checks.metas) {
      const matched =
        (meta.fileKey === rootKey &&
          (meta.target === conn.toInstance || meta.target === comp.symbol.name)) ||
        (meta.fileKey === comp.symbol.modulePath &&
          (meta.target === undefined || meta.target === comp.symbol.name));
      if (!matched) continue;
      checkArmorHostRig(
        meta,
        rootPath,
        conn.span,
        `Armor component "${comp.symbol.name}"`,
        hostRig,
        checks,
      );
      if (meta.slot !== undefined && meta.slot !== conn.fromPort)
        checks.out.push(
          errorDiag(
            rootPath,
            conn.span,
            'armor.unsupported-slot',
            `Armor component "${comp.symbol.name}" targets slot "${meta.slot}" but is connected to socket "${conn.fromPort}".`,
          ),
        );
    }
  }
};

const checkArmorContracts = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  metas: readonly ParsedArmorPieceMeta[],
  out: AssetDiagnostic[],
  reference: (file: string, rig: TypedRigContract) => void,
): void => {
  if (metas.length === 0) return;
  const pending = new Set<ParsedArmorPieceMeta>();
  for (const meta of metas) {
    const issue = meta.clearanceU !== undefined ? validateArmorClearance(meta.clearanceU) : null;
    if (issue) out.push(errorDiag(meta.filePath, meta.span, issue.code, issue.message));
    if (meta.rig !== undefined && meta.slot !== undefined) pending.add(meta);
  }
  const checks: ArmorChecks = { metas, pending, out };
  for (const asset of Object.values(hir.assets)) {
    const skeleton = hir.skeletons[asset.skeleton.key];
    const hostRig = skeleton?.rig;
    if (hostRig) checkAssemblyArmor(closure, hir, asset, hostRig, checks);
  }
  if (pending.size === 0) return;
  const unique = new Map<string, TypedRigContract | null>();
  for (const rig of Object.values(hir.rigs))
    unique.set(rig.symbol.name, unique.has(rig.symbol.name) ? null : rig);
  for (const meta of pending) {
    if (meta.rig === undefined) continue;
    const rig = unique.get(meta.rig);
    if (rig) {
      reference(meta.fileKey, rig);
      validateArmorSlot(meta, rig, out);
      continue;
    }
    out.push(
      errorDiag(
        meta.filePath,
        meta.span,
        'armor.unsupported-slot',
        `ArmorPieceMeta references ${rig === null ? 'ambiguous' : 'unknown'} rig contract "${meta.rig}" for slot "${meta.slot}".`,
      ),
    );
  }
};

// ── Hygiene checks ───────────────────────────────────────────────────────────────────────────

const addHirSymbolDeps = (
  symbolKey: string,
  hir: TypedAssetHir,
  enqueue: (sym: AssetSymbolId | undefined) => void,
): void => {
  const asset = hir.assets[symbolKey];
  if (asset) {
    enqueue(asset.skeleton);
    asset.motions.forEach(enqueue);
    for (const u of asset.uses) {
      enqueue(u.component);
      Object.values(u.portBindings).forEach(enqueue);
    }
    return;
  }
  enqueue(hir.skeletons[symbolKey]?.reference);
  const rig = hir.rigs[symbolKey];
  if (rig) Object.values(rig.sockets).forEach((s) => enqueue(s.contract));
  const comp = hir.components[symbolKey];
  if (comp) comp.ports.forEach((p) => enqueue(p.type));
  enqueue(
    hir.skeletons[symbolKey]?.rig.symbol ??
      hir.motions[symbolKey]?.rig ??
      hir.surfaces[symbolKey]?.contract,
  );
};

const indexHygieneReferences = (closure: WorkspaceCompilationClosure, hir: TypedAssetHir) => {
  const symbols = new Map<string, Map<string, string>>();
  const roots = new Set<string>();
  for (const file of closure.files) {
    const locals = new Map<string, string>();
    symbols.set(file.identity.key, locals);
    for (const decl of file.unit.declarations) {
      const key = declarationKey(file.identity.key, decl.kind, decl.id);
      locals.set(decl.id, key);
      if (
        (file.unit.kind === 'module' && decl.exported) ||
        (decl.kind === 'design' && decl.checks.length)
      )
        roots.add(key);
    }
  }
  const dependencies = new Map<string, ReadonlySet<string>>();
  const aliases = new Map<string, ReadonlySet<string>>();
  const armorMetas: ParsedArmorPieceMeta[] = [];
  const twoHanded = new Map<string, SourceSpan>();
  for (const file of closure.files) {
    const modImports = new Map(Object.entries(hir.modules[file.identity.key]?.imports ?? {}));
    aliases.set(
      file.identity.key,
      collectFileRefs(file, modImports, symbols, dependencies, armorMetas, twoHanded),
    );
  }
  const { unit, identity } = closure.root;
  if (unit.kind === 'asset' && unit.look.preset.kind === 'design') {
    const target = hir.modules[identity.key]?.imports[unit.look.preset.alias];
    const look = target && symbols.get(target)?.get(unit.look.preset.design);
    if (look) roots.add(look);
  }
  return { roots, dependencies, aliases, armorMetas, twoHanded };
};

const collectReachableSymbols = (
  hir: TypedAssetHir,
  index: ReturnType<typeof indexHygieneReferences>,
): ReadonlySet<string> => {
  const seen = new Set([...index.roots, ...Object.keys(hir.assets)]);
  const queue = [...seen];
  const enqueue = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    queue.push(key);
  };
  const enqueueSym = (sym: AssetSymbolId | undefined): void => {
    if (sym) enqueue(sym.key);
  };
  while (queue.length > 0) {
    const key = queue.pop()!;
    addHirSymbolDeps(key, hir, enqueueSym);
    index.dependencies.get(key)?.forEach(enqueue);
  }
  return seen;
};

const reportUnusedInFile = (
  file: WorkspaceCompilationFile,
  isRoot: boolean,
  usedAliases: ReadonlySet<string>,
  reachable: ReadonlySet<string>,
  out: AssetDiagnostic[],
): void => {
  for (const imp of file.unit.imports) {
    if (!usedAliases.has(imp.alias))
      out.push(
        errorDiag(
          file.identity.path,
          imp.span,
          'asset.unused-import',
          `Import alias "${imp.alias}" ("${imp.path}") is unused; remove it or reference an exported declaration.`,
        ),
      );
  }
  for (const decl of file.unit.declarations) {
    if (reachable.has(declarationKey(file.identity.key, decl.kind, decl.id))) continue;
    if (isRoot && decl.kind !== 'asset')
      out.push(
        errorDiag(
          file.identity.path,
          decl.span,
          'asset.unused-declaration',
          `Declaration "${decl.id}" in asset entry "${file.identity.path}" is unused; remove it or move reusable declarations into a module.`,
        ),
      );
    else if (!isRoot && !decl.exported)
      out.push(
        errorDiag(
          file.identity.path,
          decl.span,
          'asset.unused-declaration',
          `Private declaration "${decl.id}" in module "${file.identity.path}" is unused; remove it or reference it from an exported declaration.`,
        ),
      );
  }
};

const checkAssetHygiene = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
): readonly AssetDiagnostic[] => {
  const out: AssetDiagnostic[] = [];
  const index = indexHygieneReferences(closure, hir);
  for (const asset of Object.values(hir.assets)) {
    const span = index.twoHanded.get(asset.symbol.modulePath);
    if (!span) continue;
    const rig = hir.skeletons[asset.skeleton.key]!.rig;
    if (!Object.values(rig.sockets).some((s) => s.contract.socketRole === 'support'))
      out.push(
        errorDiag(
          hir.modules[asset.symbol.modulePath]!.path,
          span,
          'asset.missing-support-target',
          'A two-handed weapon requires a support socket.',
        ),
      );
  }
  checkArmorContracts(closure, hir, index.armorMetas, out, (file, { symbol }) => {
    index.roots.add(symbol.key);
    const edge = closure.imports.find(
      (e) => e.importer.key === file && e.target.key === symbol.modulePath,
    );
    if (edge) index.aliases.set(file, new Set([...(index.aliases.get(file) ?? []), edge.alias]));
  });
  const reachable = collectReachableSymbols(hir, index);
  for (const file of closure.files) {
    reportUnusedInFile(
      file,
      file.identity.key === closure.root.identity.key,
      index.aliases.get(file.identity.key)!,
      reachable,
      out,
    );
  }
  return out;
};

// ── Single-entry & workspace compilation ─────────────────────────────────────────────────────

type CompileAssetWorkspaceEntryResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly build: AssetBuildIdentity;
    }>
  | CompileAssetWorkspaceFailure;

type CompileAssetWorkspaceDetailedResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly build: AssetBuildIdentity;
      readonly telemetry: AssetAuthoringTelemetry;
    }>
  | CompileAssetWorkspaceFailure;

type LoweringResult =
  | Readonly<{
      readonly ok: true;
      readonly model: CompiledModel;
      readonly telemetry: AssetAuthoringTelemetry;
    }>
  | Readonly<{ readonly ok: false; readonly result: CompileAssetWorkspaceFailure }>;

const collectAuthoringTelemetry = (
  plans: Parameters<typeof lowerIndexedAssetGeometry>[1],
  ir: InstantiatedAssetIr,
  rig: TypedRigContract,
  unit: WorkspaceEntryCompilation['closure']['root']['unit'],
): AssetAuthoringTelemetry => {
  const textureTelemetry: Record<string, TextureAuthoringTelemetry> = Object.create(null);
  for (const plan of plans)
    if (plan.telemetry !== undefined) textureTelemetry[plan.texture.id] = plan.telemetry;
  return {
    ...(unit.kind === 'asset' && unit.waivers && { waivers: unit.waivers }),
    textures: textureTelemetry,
    rigContract: rig.symbol.name,
    sockets: ir.connections.map((c) => ({
      role: c.role,
      boneId: c.targetBoneId,
      fromPort: c.fromPort,
      toPort: c.toPort,
    })),
    anchors: Object.values(rig.anchors)
      .sort((a, b) => compareText(a.id, b.id))
      .map((a) => ({
        id: a.id,
        ...(a.role && { role: a.role }),
        jointId: a.joint,
        offset: a.offset,
      })),
    rigSockets: Object.entries(rig.sockets)
      .sort(([a], [b]) => compareText(a, b))
      .map(([id, s]) => ({
        id,
        contract: s.contract.name,
        role: s.contract.socketRole,
        assist: s.assist,
        links: s.chain ? rig.chains[s.chain]!.joints : undefined,
        jointId: s.joint,
        origin: [
          fractionToFloat(s.frame.origin[0]),
          fractionToFloat(s.frame.origin[1]),
          fractionToFloat(s.frame.origin[2]),
        ] as const,
        xAxis: [...s.frame.xAxis] as const,
        upAxis: [...s.frame.yAxis] as const,
        zAxis: [...s.frame.zAxis] as const,
      })),
  };
};

const lowerClosure = (closure: WorkspaceEntryCompilation['closure']): LoweringResult => {
  const location = rootLocationOf(closure);
  const failWith = (diagnostics: readonly AssetDiagnostic[]): LoweringResult => ({
    ok: false,
    result: failWithDiagnostics(
      mapWorkspaceDiagnostics(diagnostics, closure.files, location.packageName),
    ),
  });
  const hir = buildAssetHir(closure);
  if (!hir.ok) return failWith(hir.diagnostics);
  const hygiene = checkAssetHygiene(closure, hir.hir);
  if (hygiene.length > 0) return failWith(hygiene);
  const instantiated = instantiateAsset(hir.hir);
  if (!instantiated.ok) return failWith(instantiated.diagnostics);
  const textures = lowerAssetTextures(hir.hir, instantiated.ir);
  if (!textures.ok) return failWith(textures.diagnostics);
  const rig = lowerAssetRigAndMotions(hir.hir, instantiated.ir);
  if (!rig.ok) return failWith(rig.diagnostics);
  const geometryIssues: AssetDiagnostic[] = [];
  const geometry = lowerIndexedAssetGeometry(
    instantiated.ir,
    textures.plans,
    hir.hir.skeletons[instantiated.ir.skeleton.key]!.rig,
    (path, span, code, message, hint, details) =>
      geometryIssues.push({
        ...declFailure(code, message, span, details),
        path,
        ...(hint && { hint }),
      }),
  );
  if (geometryIssues.length > 0) return failWith(geometryIssues);
  if (geometry === null) return failWith([geometryFailureDiagnostic(location)]);
  const slots = indexExpressionSlots(geometry.nodes);
  const exprDiagnostics = validateMotionExpressionRefs(instantiated.ir, slots);
  if (exprDiagnostics.length > 0) return failWith(exprDiagnostics);
  const expressions = planMotionExpressions(
    instantiated.ir.motionKeysUsed,
    slots,
    rig.animations,
    rig.expressionSpecsByClipId,
  );
  if (!expressions.ok) return failWith(expressions.diagnostics);
  const animations = pinDeathAnimationsToGround(rig.bones, geometry.nodes, rig.animations);
  const finalized = finalizeCompiledModel(
    instantiated.ir,
    rig.bones,
    geometry.nodes,
    rig.roots,
    animations,
    textures.plans,
    textures.resolution,
    location,
    expressions.plans,
  );
  if (!finalized.ok) return { ok: false, result: failWithDiagnostics(finalized.diagnostics) };
  const { states } = instantiated.ir;
  const issue = spaceIssue(finalized.model.scene, animations, geometry.spaces, states);
  if (issue)
    return {
      ok: false,
      result: failWithDiagnostics([rootDiagnostic(location, 'asset.invalid-space', issue)]),
    };
  return {
    ok: true,
    model: states ? { ...finalized.model, states } : finalized.model,
    telemetry: {
      ...(geometry.spaces.length ? { spaces: geometry.spaces } : {}),
      ...collectAuthoringTelemetry(
        textures.plans,
        instantiated.ir,
        hir.hir.skeletons[instantiated.ir.skeleton.key]!.rig,
        closure.root.unit,
      ),
    },
  };
};

const failClosed = <T>(
  code: string,
  message: string,
  run: () => T | CompileAssetWorkspaceFailure,
): T | CompileAssetWorkspaceFailure => {
  try {
    return run();
  } catch {
    return failWithDiagnostics([errorDiagnostic(code, message)]);
  }
};

const compileResolvedAssetWorkspaceEntryDetailed = (
  workspaceHash: Sha256Digest,
  resolved: WorkspaceEntryCompilation,
): CompileAssetWorkspaceDetailedResult =>
  failClosed('asset.compiler-failure', 'Asset compilation failed closed.', () => {
    const lowered = lowerClosure(resolved.closure);
    if (!lowered.ok) return lowered.result;
    return deepFreeze({
      ok: true as const,
      model: lowered.model,
      build: deepFreeze({
        packageName: resolved.build.packageName,
        entryName: resolved.build.entryName,
        path: resolved.build.entryPath,
        workspaceHash,
        closureHash: resolved.build.closureHash,
        buildKey: resolved.build.buildKey,
        compilerFingerprint: resolved.build.compilerFingerprint,
        productHash: sha256Digest(canonicalJsonString(lowered.model)) as Sha256Digest,
      }),
      telemetry: lowered.telemetry,
    });
  });

/** Internal compilation of one entry from an already validated, invocation-owned snapshot. */
export const compileAssetWorkspaceEntryFromSnapshot = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
): CompileAssetWorkspaceEntryResult =>
  failClosed('asset.compiler-failure', 'Asset compilation failed closed.', () => {
    const resolved = resolveWorkspaceEntryCompilationFromSnapshot(snapshot, selector);
    if (!resolved.ok) return failWithDiagnostics(resolved.diagnostics);
    const result = compileResolvedAssetWorkspaceEntryDetailed(
      snapshot.workspaceHash,
      resolved.value,
    );
    return result.ok
      ? deepFreeze({ ok: true as const, model: result.model, build: result.build })
      : result;
  });

/** Compile one selected workspace entry through the complete hermetic pipeline. */
export const compileAssetWorkspaceEntry = (
  workspace: AuthoredAssetWorkspace,
  selector: WorkspaceEntrySelector,
  options: ResolveWorkspaceEntryOptions = {},
): CompileAssetWorkspaceEntryResult =>
  failClosed('asset.compiler-failure', 'Asset compilation failed closed.', () => {
    const prepared = prepareCompilationSnapshot(workspace, options);
    if (!prepared.ok) return failWithDiagnostics(prepared.diagnostics);
    return compileAssetWorkspaceEntryFromSnapshot(prepared.value, selector);
  });

// ── Workspace-wide candidate compilation ─────────────────────────────────────────────────────

type CandidateProduct = Extract<CompileAssetWorkspaceDetailedResult, { readonly ok: true }> & {
  readonly entry: WorkspaceEntrySelector;
  readonly outputs: readonly RawDeclaredOutput[];
  readonly imports: WorkspaceEntryCompilation['closure']['root']['unit']['imports'];
  readonly previews: readonly RawDeclaredPreview[];
  readonly traits: AssetTraits;
  readonly look: LookBlockSpec;
};

interface DiagnosticSink {
  readonly diagnostics: WorkspaceDiagnostic[];
  readonly push: (values: readonly WorkspaceDiagnostic[]) => boolean;
}

const createDiagnosticSink = (maxDiagnostics: number): DiagnosticSink => {
  const diagnostics: WorkspaceDiagnostic[] = [];
  const emitted = new Set<string>();
  return {
    diagnostics,
    push: (values) => {
      for (const item of values) {
        const key = [
          item.code,
          item.source?.packageName ?? '',
          item.source?.path ?? '',
          item.source?.start.offset ?? -1,
          item.source?.end.offset ?? -1,
          item.message,
        ].join('\u0000');
        if (emitted.has(key)) continue;
        emitted.add(key);
        diagnostics.push(item);
        if (diagnostics.length >= maxDiagnostics) return false;
      }
      return true;
    },
  };
};

const reportOrphanModules = (
  workspace: AuthoredAssetWorkspace,
  reachableModules: ReadonlySet<string>,
  sink: DiagnosticSink,
): void => {
  for (const pkg of workspace.manifest.packages) {
    if (pkg.name === 'std') continue;
    for (const module of pkg.manifest.modules) {
      if (reachableModules.has(`${pkg.name}\u0000${joinLogicalPath(pkg.root, module.path)}`))
        continue;
      if (
        !sink.push([
          errorDiagnostic(
            'workspace.module.orphan',
            `Declared module "${pkg.name}:${module.subpath}" is unreachable from every asset entry.`,
          ),
        ])
      )
        return;
    }
  }
};

/** Validate every entry and module using one invocation-owned parser snapshot. */
export const compileWorkspaceCandidate = (
  input: AuthoredAssetWorkspace,
  readAsset?: AssetSourceReader,
):
  | Readonly<{
      readonly ok: true;
      readonly workspace: AuthoredAssetWorkspace;
      readonly workspaceHash: Sha256Digest;
      readonly products: readonly CandidateProduct[];
    }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly WorkspaceDiagnostic[] }> =>
  failClosed('workspace.change.failure', 'Workspace change validation failed closed.', () => {
    const prepared = prepareCompilationSnapshot(input, {}, readAsset);
    if (!prepared.ok) return failWithDiagnostics(prepared.diagnostics);
    const snapshot = prepared.value;
    const sink = createDiagnosticSink(snapshot.limits.maxDiagnostics);
    const entries = resolveCompilationEntries(snapshot);
    if (!entries.ok) return failWithDiagnostics(entries.diagnostics);
    const products: CandidateProduct[] = [];
    const reachableModules = new Set<string>();
    for (const resolved of entries.value) {
      for (const node of resolved.build.nodes)
        if (node.kind === 'module') reachableModules.add(`${node.packageName}\u0000${node.path}`);
      const compiled = compileResolvedAssetWorkspaceEntryDetailed(snapshot.workspaceHash, resolved);
      if (!compiled.ok) {
        if (!sink.push(compiled.diagnostics)) break;
        continue;
      }
      const { packageName, entryName } = resolved.build;
      const rootUnit = resolved.closure.root.unit;
      const meta =
        rootUnit.kind === 'asset'
          ? {
              outputs: rootUnit.outputs,
              previews: rootUnit.previews,
              traits: rootUnit.traits,
              look: rootUnit.look,
            }
          : {
              outputs: [],
              previews: [],
              traits: DEFAULT_TRAITS,
              look: defaultLookBlock(rootUnit.span),
            };
      products.push({
        entry: { packageName, entryName },
        ...compiled,
        imports: rootUnit.imports,
        ...meta,
      });
    }
    if (sink.diagnostics.length < snapshot.limits.maxDiagnostics)
      reportOrphanModules(snapshot.workspace, reachableModules, sink);
    if (sink.diagnostics.length > 0) return failWithDiagnostics(sink.diagnostics);
    return deepFreeze({
      ok: true as const,
      workspace: snapshot.workspace,
      workspaceHash: snapshot.workspaceHash,
      products,
    });
  });
