import { declFailure } from '@ashfox/internal-contracts';
import { decimateQuatSamples, decimateVec3Samples } from '../../../animation/bake';
import { pinDeathAnimationsToGround } from '../../../animation/deathPin';
import { canonicalJsonString } from '../../../canonicalJson';
import { isArmorPieceMetaSchema, validateArmorClearance } from '../../../hooks/armor/contract';
import type { HookMetaDecl } from '../../../hooks/contract';
import { parseHooksSource } from '../../../hooks/parse';
import { collectUsedHookAliases } from '../../../hooks/resolve';
import { deepFreeze } from '../../../immutable';
import type { CompiledModel } from '../../../model/compiled';
import { indexExpressionSlots } from '../../../model/expression';
import { jointBinding } from '../../../model/joint';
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
import {
  errorDiagnostic,
  sortWorkspaceDiagnostics,
  type WorkspaceDiagnostic,
} from '../../../project/workspace/diagnostic';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
  resolveWorkspaceEntryCompilationFromSnapshot,
  type ResolveWorkspaceEntryOptions,
} from '../../../project/workspace/graph';
import type { WorkspaceEntrySelector } from '../../../project/workspace/graph/contract';
import type {
  WorkspaceCompilationSnapshot,
  WorkspaceEntryCompilation,
} from '../../../project/workspace/graph/visit';
import { joinLogicalPath } from '../../../project/workspace/path';
import { sha256Digest } from '../../../provenance/digest';
import { finalizeCompiledModel, lowerIndexedAssetGeometry } from './geometry';
import { buildAssetHir } from './hir';
import { instantiateAsset } from './instantiate';
import {
  directNames,
  failWithDiagnostics,
  geometryFailureDiagnostic,
  mapWorkspaceDiagnostics,
  rootLocationOf,
  type AssetSymbolId,
  type CompileAssetWorkspaceFailure,
  type InstantiatedAssetIr,
  type RootLocation,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedComponent,
  type TypedRigContract,
} from './ir';
import * as rigModule from './rig';
import { planMotionExpressions, validateMotionExpressionRefs, type BoneIndex } from './rig';
import { lowerAssetTextures } from './texturePlan';
import { isFillToneProperty } from './textureRaster';
import { dottedExprName, exprChildren } from './value';

const { freeze } = Object;

// ── Reference & hygiene walking ──────────────────────────────────────────────────────────────

const declarationKey = (fileKey: string, kind: AssetDeclaration['kind'], id: string): string =>
  [fileKey, kind, id].join('\u0000');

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

const walkExpr = (expr: ProgramExpr, refs: FileRefSet): void => {
  if (expr.kind === 'name' || expr.kind === 'member') {
    const dotted = dottedExprName(expr);
    if (dotted !== null) recordDottedRef(dotted, refs);
  }
  for (const child of exprChildren(expr)) walkExpr(child, refs);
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
  if (file === undefined || !qname) return;
  const key = refs.symbols.get(file)?.get(qname.segments.at(-1)!);
  if (key) refs.dependencies.add(key);
};

const isProgramExpr = (node: object): node is ProgramExpr => {
  const kind = (node as { readonly kind?: unknown }).kind;
  return typeof kind === 'string' && EXPR_KINDS.has(kind);
};

const walkSpecialNode = (node: Record<string, unknown>, refs: FileRefSet): boolean => {
  const kind = node.kind;
  if (kind === 'tone' || kind === 'qualified-name') return true;
  if (kind === 'mask') {
    const source = node.source as { readonly kind?: string } | undefined;
    if (source?.kind === 'qualified-name') recordQNameDep(source as AssetQualifiedName, refs);
    return true;
  }
  if (kind === 'stamp-decl') {
    const source = node.source as { readonly kind?: string; readonly target?: AssetQualifiedName };
    if (source?.kind === 'reference') walkQName(source.target, refs);
    return true;
  }
  if (kind === 'style' || kind === 'chart')
    recordQNameDep(node.parent as AssetQualifiedName | null, refs);
  return false;
};

const walkAst = (value: unknown, refs: FileRefSet, scope?: unknown): void => {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) if (!isFillToneProperty(scope, item)) walkAst(item, refs);
    return;
  }
  const node = value as Record<string, unknown>;
  if (isProgramExpr(node)) return walkExpr(node, refs);
  if (walkSpecialNode(node, refs)) return;
  for (const key of Object.keys(node)) {
    if (key !== 'span') walkAst(node[key], refs, node.kind);
  }
};

const walkDecl = (decl: AssetDeclaration, refs: FileRefSet): void => {
  if (decl.kind === 'mask' || decl.kind === 'stamp') return;
  if (decl.kind === 'rig-contract') decl.sockets.forEach((s) => walkQName(s.contract, refs));
  else if (decl.kind === 'skeleton') walkQName(decl.implements, refs);
  else if (decl.kind === 'surface') walkQName(decl.contract, refs);
  else if (decl.kind === 'motion') walkQName(decl.rig, refs);
  else if (decl.kind === 'component') decl.ports.forEach((p) => walkQName(p.type, refs));
  else if (decl.kind === 'asset') {
    walkQName(decl.skeleton, refs);
    decl.motions.forEach((m) => walkQName(m, refs));
    decl.uses.forEach((u) => walkQName(u.component, refs));
  }
  walkAst(decl, refs);
};

const collectFileRefs = (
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
    walkDecl(decl, refs);
    if (refs.dependencies.size)
      dependencies.set(declarationKey(localKey, decl.kind, decl.id), refs.dependencies);
  }
  if (file.unit.kind === 'asset') {
    for (const alias of previewCameraAliases(file.unit.previews)) aliases.add(alias);
    if (file.unit.look.preset.kind === 'design') aliases.add(file.unit.look.preset.alias);
  }
  const hookAliases = collectUsedHookAliases(
    parseHooksSource(file.source, file.identity.path, { allowHostStatements: true }).unit,
  );
  for (const alias of hookAliases) if (fileImports.has(alias)) aliases.add(alias);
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

const armorDiagnostic = (
  path: string,
  span: SourceSpan,
  code: 'armor.unsupported-slot' | 'armor.rig-mismatch' | 'armor.clearance-violation',
  message: string,
): AssetDiagnostic => freeze({ severity: 'error', path, span, code, message });

const readArmorMetaDecl = (
  fileKey: string,
  filePath: string,
  decl: HookMetaDecl,
): ParsedArmorPieceMeta => {
  let rig: string | undefined;
  let slot: string | undefined;
  let clearanceU: number | undefined;
  for (const prop of decl.props) {
    if (prop.name === 'rig' && prop.value.kind === 'string') rig = prop.value.value;
    else if (prop.name === 'slot' && prop.value.kind === 'string') slot = prop.value.value;
    else if (prop.name === 'clearance_u' && prop.value.kind === 'number')
      clearanceU = prop.value.value;
  }
  return freeze({
    fileKey,
    filePath,
    ...(decl.target !== undefined ? { target: decl.target } : {}),
    ...(rig !== undefined ? { rig } : {}),
    ...(slot !== undefined ? { slot } : {}),
    ...(clearanceU !== undefined ? { clearanceU } : {}),
    span: freeze({ start: decl.span.start, end: decl.span.end }),
  });
};

const extractArmorPieceMetas = (
  closure: WorkspaceCompilationClosure,
): readonly ParsedArmorPieceMeta[] => {
  const metas: ParsedArmorPieceMeta[] = [];
  for (const file of closure.files) {
    if (!file.source.includes('ArmorPieceMeta')) continue;
    const parsed = parseHooksSource(file.source, file.identity.path, { allowHostStatements: true });
    for (const decl of parsed.unit.meta) {
      if (isArmorPieceMetaSchema(decl.schema))
        metas.push(readArmorMetaDecl(file.identity.key, file.identity.path, decl));
    }
  }
  return metas;
};

const validateArmorSlot = (
  meta: ParsedArmorPieceMeta,
  rig: TypedRigContract,
  out: AssetDiagnostic[],
): void => {
  if (meta.slot === undefined || meta.rig !== rig.symbol.name) return;
  if (rig.sockets[meta.slot]?.contract.socketRole !== 'armor') {
    out.push(
      armorDiagnostic(
        meta.filePath,
        meta.span,
        'armor.unsupported-slot',
        `Armor slot "${meta.slot}" is not declared on rig contract "${meta.rig}".`,
      ),
    );
  }
};

const checkStandaloneArmorSlots = (
  pending: ReadonlySet<ParsedArmorPieceMeta>,
  reference: (file: string, rig: TypedRigContract) => void,
  hir: TypedAssetHir,
  out: AssetDiagnostic[],
): void => {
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
    const reason = rig === null ? 'ambiguous' : 'unknown';
    out.push(
      armorDiagnostic(
        meta.filePath,
        meta.span,
        'armor.unsupported-slot',
        `ArmorPieceMeta references ${reason} rig contract "${meta.rig}" for slot "${meta.slot}".`,
      ),
    );
  }
};

const matchesConnectedComponent = (
  meta: ParsedArmorPieceMeta,
  rootKey: string,
  instanceId: string,
  component: TypedComponent,
): boolean => {
  if (
    meta.fileKey === rootKey &&
    (meta.target === instanceId || meta.target === component.symbol.name)
  )
    return true;
  return (
    meta.fileKey === component.symbol.modulePath &&
    (meta.target === undefined || meta.target === component.symbol.name)
  );
};

const reportComponentArmorMismatches = (
  rootKey: string,
  rootPath: string,
  instanceId: string,
  fromPort: string,
  span: SourceSpan,
  component: TypedComponent,
  hostRig: TypedRigContract,
  checks: ArmorChecks,
): void => {
  const hostRigName = hostRig.symbol.name;
  for (const meta of checks.metas) {
    if (!matchesConnectedComponent(meta, rootKey, instanceId, component)) continue;
    if (checks.pending.delete(meta)) validateArmorSlot(meta, hostRig, checks.out);
    if (meta.rig !== undefined && meta.rig !== hostRigName) {
      checks.out.push(
        armorDiagnostic(
          rootPath,
          span,
          'armor.rig-mismatch',
          `Armor component "${component.symbol.name}" targets rig "${meta.rig}" but host model uses rig "${hostRigName}".`,
        ),
      );
    }
    if (meta.slot !== undefined && meta.slot !== fromPort) {
      checks.out.push(
        armorDiagnostic(
          rootPath,
          span,
          'armor.unsupported-slot',
          `Armor component "${component.symbol.name}" targets slot "${meta.slot}" but is connected to socket "${fromPort}".`,
        ),
      );
    }
  }
};

const checkAssemblyArmorConnections = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  asset: TypedAssetAssembly,
  hostRig: TypedRigContract,
  checks: ArmorChecks,
): void => {
  const useByInstance = new Map(asset.uses.map((u) => [u.id, u]));
  for (const conn of asset.connections) {
    if (conn.fromInstance !== 'skeleton') continue;
    const use = useByInstance.get(conn.toInstance);
    const component = use === undefined ? undefined : hir.components[use.component.key];
    if (component !== undefined) {
      reportComponentArmorMismatches(
        closure.root.identity.key,
        closure.root.identity.path,
        conn.toInstance,
        conn.fromPort,
        conn.span,
        component,
        hostRig,
        checks,
      );
    }
  }
};

const checkRootArmorMetas = (
  rootKey: string,
  hostRig: TypedRigContract,
  checks: ArmorChecks,
): void => {
  if (
    hostRig.anchors.mount &&
    !Object.values(hostRig.sockets).some(({ contract }) => contract.socketRole === 'armor')
  )
    return;
  const hostRigName = hostRig.symbol.name;
  for (const meta of checks.metas) {
    if (meta.fileKey !== rootKey || meta.target !== undefined) continue;
    if (checks.pending.delete(meta)) validateArmorSlot(meta, hostRig, checks.out);
    if (meta.rig !== undefined && meta.rig !== hostRigName) {
      checks.out.push(
        armorDiagnostic(
          meta.filePath,
          meta.span,
          'armor.rig-mismatch',
          `ArmorPieceMeta targets rig "${meta.rig}" but host model uses rig "${hostRigName}".`,
        ),
      );
    }
  }
};

const checkArmorContracts = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  out: AssetDiagnostic[],
  reference: (file: string, rig: TypedRigContract) => void,
): void => {
  const metas = extractArmorPieceMetas(closure);
  if (metas.length === 0) return;
  const pending = new Set<ParsedArmorPieceMeta>();
  for (const meta of metas) {
    if (meta.clearanceU !== undefined) {
      const clearanceIssue = validateArmorClearance(meta.clearanceU);
      if (clearanceIssue)
        out.push(
          armorDiagnostic(meta.filePath, meta.span, clearanceIssue.code, clearanceIssue.message),
        );
    }
    if (meta.rig !== undefined && meta.slot !== undefined) pending.add(meta);
  }
  const checks: ArmorChecks = { metas, pending, out };
  for (const asset of Object.values(hir.assets)) {
    const skeleton = hir.skeletons[asset.skeleton.key];
    const hostRig = skeleton === undefined ? undefined : hir.rigs[skeleton.rig.key];
    if (!hostRig) continue;
    checkRootArmorMetas(closure.root.identity.key, hostRig, checks);
    checkAssemblyArmorConnections(closure, hir, asset, hostRig, checks);
  }
  checkStandaloneArmorSlots(pending, reference, hir, out);
};

// ── Hygiene checks ───────────────────────────────────────────────────────────────────────────

const hygieneDiagnostic = (
  path: string,
  span: AssetDiagnostic['span'],
  code: string,
  message: string,
): AssetDiagnostic => freeze({ severity: 'error', path, span, code, message });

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
  const rig = hir.rigs[symbolKey];
  if (rig) Object.values(rig.sockets).forEach((s) => enqueue(s.contract));
  const comp = hir.components[symbolKey];
  if (comp) comp.ports.forEach((p) => enqueue(p.type));
  enqueue(
    hir.skeletons[symbolKey]?.rig ??
      hir.motions[symbolKey]?.rig ??
      hir.surfaces[symbolKey]?.contract,
  );
};

const buildImportAliasMap = (
  closure: WorkspaceCompilationClosure,
): Map<string, Map<string, string>> => {
  const imports = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    const aliases = imports.get(edge.importer.key) ?? new Map<string, string>();
    aliases.set(edge.alias, edge.target.key);
    imports.set(edge.importer.key, aliases);
  }
  return imports;
};

const indexHygieneReferences = (closure: WorkspaceCompilationClosure) => {
  const imports = buildImportAliasMap(closure);
  const symbols = new Map<string, Map<string, string>>();
  const roots = new Set<string>();
  for (const file of closure.files) {
    const locals = new Map<string, string>();
    symbols.set(file.identity.key, locals);
    for (const decl of file.unit.declarations) {
      const key = declarationKey(file.identity.key, decl.kind, decl.id);
      locals.set(decl.id, key);
      if (decl.kind === 'design' && decl.checks.length) roots.add(key);
    }
  }
  const dependencies = new Map<string, ReadonlySet<string>>();
  const aliases = new Map<string, ReadonlySet<string>>();
  for (const file of closure.files) {
    aliases.set(
      file.identity.key,
      collectFileRefs(file, imports.get(file.identity.key) ?? new Map(), symbols, dependencies),
    );
  }
  const { unit, identity } = closure.root;
  if (unit.kind === 'asset' && unit.look.preset.kind === 'design') {
    const target = imports.get(identity.key)?.get(unit.look.preset.alias);
    const look = target && symbols.get(target)?.get(unit.look.preset.design);
    if (look) roots.add(look);
  }
  return { roots, dependencies, aliases };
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
    if (!usedAliases.has(imp.alias)) {
      out.push(
        hygieneDiagnostic(
          file.identity.path,
          imp.span,
          'asset.unused-import',
          `Import alias "${imp.alias}" ("${imp.path}") is unused; remove it or reference an exported declaration.`,
        ),
      );
    }
  }
  for (const decl of file.unit.declarations) {
    if (reachable.has(declarationKey(file.identity.key, decl.kind, decl.id))) continue;
    if (isRoot && decl.kind !== 'asset') {
      out.push(
        hygieneDiagnostic(
          file.identity.path,
          decl.span,
          'asset.unused-declaration',
          `Declaration "${decl.id}" in asset entry "${file.identity.path}" is unused; remove it or move reusable declarations into a module.`,
        ),
      );
    } else if (!isRoot && !decl.exported) {
      out.push(
        hygieneDiagnostic(
          file.identity.path,
          decl.span,
          'asset.unused-declaration',
          `Private declaration "${decl.id}" in module "${file.identity.path}" is unused; remove it or export it for reuse.`,
        ),
      );
    }
  }
};

const checkAssetHygiene = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
): readonly AssetDiagnostic[] => {
  const out: AssetDiagnostic[] = [];
  const index = indexHygieneReferences(closure);
  checkArmorContracts(closure, hir, out, (file, { symbol }) => {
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

type GeometryNodes = NonNullable<ReturnType<typeof lowerIndexedAssetGeometry>>['nodes'];
type GeometryResult =
  | Readonly<{ readonly ok: true; readonly nodes: GeometryNodes }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly AssetDiagnostic[] }>;

const lowerGeometryStage = (
  bones: BoneIndex,
  ir: InstantiatedAssetIr,
  plans: Parameters<typeof lowerIndexedAssetGeometry>[1],
  location: RootLocation,
): GeometryResult => {
  const geometryIssues: AssetDiagnostic[] = [];
  const geometry = lowerIndexedAssetGeometry(
    ir,
    plans,
    bones,
    (path, span, code, message, hint, details) =>
      geometryIssues.push(
        freeze({ ...declFailure(code, message, span, details), path, ...(hint && { hint }) }),
      ),
  );
  if (geometryIssues.length > 0) return { ok: false, diagnostics: geometryIssues };
  if (geometry === null) return { ok: false, diagnostics: [geometryFailureDiagnostic(location)] };
  return { ok: true, nodes: geometry.nodes };
};

const collectAuthoringTelemetry = (
  plans: Parameters<typeof lowerIndexedAssetGeometry>[1],
  ir: InstantiatedAssetIr,
  unit: WorkspaceEntryCompilation['closure']['root']['unit'],
  motionPurposes: AssetAuthoringTelemetry['motionPurposes'],
): AssetAuthoringTelemetry => {
  const textureTelemetry: Record<string, TextureAuthoringTelemetry> = Object.create(null);
  for (const plan of plans)
    if (plan.telemetry !== undefined) textureTelemetry[plan.texture.id] = plan.telemetry;
  const anchors = Object.values(ir.anchors ?? {})
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((a) => ({
      id: a.id,
      ...(a.role && { role: a.role }),
      jointId: a.joint,
      offset: a.offset,
    }));
  const rigSockets = (ir.rigSockets ?? []).map((s) => ({
    id: s.id,
    contract: s.contract,
    role: s.role,
    jointId: s.joint,
    origin: s.origin,
    xAxis: s.xAxis,
    upAxis: s.upAxis,
    zAxis: s.zAxis,
  }));
  const boneRoles = ir.bones.map((b) => ({
    boneId: b.id,
    semanticJoint: b.semanticJoint,
    ...jointBinding(b),
  }));
  return {
    ...(unit.kind === 'asset' && unit.waivers && { waivers: unit.waivers }),
    motionPurposes,
    textures: textureTelemetry,
    rigContract: ir.rig.name,
    sockets: ir.connections.map((c) => ({
      role: c.role,
      boneId: c.targetBoneId,
      fromPort: c.fromPort,
      toPort: c.toPort,
    })),
    anchors,
    rigSockets,
    boneRoles,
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
  const rig = rigModule.lowerAssetRigAndMotions(instantiated.ir);
  if (!rig.ok) return failWith(rig.diagnostics);
  const geometry = lowerGeometryStage(rig.boneIndex, instantiated.ir, textures.plans, location);
  if (!geometry.ok) return failWith(geometry.diagnostics);
  const slots = indexExpressionSlots(geometry.nodes);
  const exprDiagnostics = validateMotionExpressionRefs(instantiated.ir, slots);
  if (exprDiagnostics.length > 0) return failWith(exprDiagnostics);
  const expressions = planMotionExpressions(
    instantiated.ir.budget,
    slots,
    rig.animations,
    rig.expressionSpecsByClipId,
  );
  if (!expressions.ok) return failWith(expressions.diagnostics);
  const animations = pinDeathAnimationsToGround(
    rig.solverBones,
    geometry.nodes,
    rig.animations,
    rig.motionPurposes,
    decimateVec3Samples,
    decimateQuatSamples,
  );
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
  return {
    ok: true,
    model: finalized.model,
    telemetry: collectAuthoringTelemetry(
      textures.plans,
      instantiated.ir,
      closure.root.unit,
      rig.motionPurposes,
    ),
  };
};

const buildIdentity = (
  workspaceHash: Sha256Digest,
  resolved: WorkspaceEntryCompilation,
  model: CompiledModel,
): AssetBuildIdentity =>
  deepFreeze({
    packageName: resolved.build.packageName,
    entryName: resolved.build.entryName,
    path: resolved.build.entryPath,
    workspaceHash,
    closureHash: resolved.build.closureHash,
    buildKey: resolved.build.buildKey,
    compilerFingerprint: resolved.build.compilerFingerprint,
    productHash: sha256Digest(canonicalJsonString(model)) as Sha256Digest,
  });

/** Internal lowering returning model, build identity, and pre-grain authoring telemetry. */
const compileResolvedAssetWorkspaceEntryDetailed = (
  workspaceHash: Sha256Digest,
  resolved: WorkspaceEntryCompilation,
): CompileAssetWorkspaceDetailedResult => {
  try {
    const lowered = lowerClosure(resolved.closure);
    if (!lowered.ok) return lowered.result;
    return deepFreeze({
      ok: true as const,
      model: lowered.model,
      build: buildIdentity(workspaceHash, resolved, lowered.model),
      telemetry: lowered.telemetry,
    });
  } catch {
    return failWithDiagnostics([
      errorDiagnostic('asset.compiler-failure', 'Asset compilation failed closed.'),
    ]);
  }
};

/** Internal compilation of one entry from an already validated, invocation-owned snapshot. */
export const compileAssetWorkspaceEntryFromSnapshot = (
  snapshot: WorkspaceCompilationSnapshot,
  selector: WorkspaceEntrySelector,
): CompileAssetWorkspaceEntryResult => {
  try {
    const resolved = resolveWorkspaceEntryCompilationFromSnapshot(snapshot, selector);
    if (!resolved.ok) return failWithDiagnostics(resolved.diagnostics);
    const result = compileResolvedAssetWorkspaceEntryDetailed(
      snapshot.workspaceHash,
      resolved.value,
    );
    return result.ok
      ? deepFreeze({ ok: true as const, model: result.model, build: result.build })
      : result;
  } catch {
    return failWithDiagnostics([
      errorDiagnostic('asset.compiler-failure', 'Asset compilation failed closed.'),
    ]);
  }
};

/** Compile one selected workspace entry through the complete hermetic pipeline. */
export const compileAssetWorkspaceEntry = (
  workspace: AuthoredAssetWorkspace,
  selector: WorkspaceEntrySelector,
  options: ResolveWorkspaceEntryOptions = {},
): CompileAssetWorkspaceEntryResult => {
  try {
    const prepared = prepareCompilationSnapshot(workspace, options);
    if (!prepared.ok) return failWithDiagnostics(prepared.diagnostics);
    return compileAssetWorkspaceEntryFromSnapshot(prepared.value, selector);
  } catch {
    return failWithDiagnostics([
      errorDiagnostic('asset.compiler-failure', 'Asset compilation failed closed.'),
    ]);
  }
};

// ── Workspace-wide candidate compilation ─────────────────────────────────────────────────────

type CandidateProduct = Extract<CompileAssetWorkspaceDetailedResult, { readonly ok: true }> & {
  readonly entry: WorkspaceEntrySelector;
  readonly outputs: readonly RawDeclaredOutput[];
  readonly imports: WorkspaceEntryCompilation['closure']['root']['unit']['imports'];
  readonly previews: readonly RawDeclaredPreview[];
  readonly traits: AssetTraits;
  readonly look: LookBlockSpec;
};

type CompileWorkspaceCandidateResult =
  | Readonly<{
      readonly ok: true;
      readonly workspace: AuthoredAssetWorkspace;
      readonly workspaceHash: Sha256Digest;
      readonly products: readonly CandidateProduct[];
    }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly WorkspaceDiagnostic[] }>;

const workspaceDiagnosticKey = (item: WorkspaceDiagnostic): string =>
  [
    item.code,
    item.source?.packageName ?? '',
    item.source?.path ?? '',
    item.source?.start.offset ?? -1,
    item.source?.end.offset ?? -1,
    item.message,
  ].join('\u0000');

const workspaceFailure = (
  diagnostics: readonly WorkspaceDiagnostic[],
): CompileWorkspaceCandidateResult =>
  deepFreeze({ ok: false as const, diagnostics: sortWorkspaceDiagnostics(diagnostics) });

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
      for (const value of values) {
        const key = workspaceDiagnosticKey(value);
        if (emitted.has(key)) continue;
        emitted.add(key);
        diagnostics.push(value);
        if (diagnostics.length >= maxDiagnostics) return false;
      }
      return true;
    },
  };
};

const buildCandidateProduct = (
  resolved: WorkspaceEntryCompilation,
  compiled: Extract<CompileAssetWorkspaceDetailedResult, { readonly ok: true }>,
): CandidateProduct => {
  const { packageName, entryName } = resolved.build;
  const rootUnit = resolved.closure.root.unit;
  return {
    entry: { packageName, entryName },
    ...compiled,
    outputs: rootUnit.kind === 'asset' ? rootUnit.outputs : [],
    imports: rootUnit.imports,
    previews: rootUnit.kind === 'asset' ? rootUnit.previews : [],
    traits: rootUnit.kind === 'asset' ? rootUnit.traits : DEFAULT_TRAITS,
    look: rootUnit.kind === 'asset' ? rootUnit.look : defaultLookBlock(rootUnit.span),
  };
};

const compileWorkspaceEntries = (
  entries: readonly WorkspaceEntryCompilation[],
  snapshot: WorkspaceCompilationSnapshot,
  sink: DiagnosticSink,
) => {
  const products: CandidateProduct[] = [];
  const reachableModules = new Set<string>();
  for (const resolved of entries) {
    for (const node of resolved.build.nodes)
      if (node.kind === 'module') reachableModules.add(`${node.packageName}\u0000${node.path}`);
    const compiled = compileResolvedAssetWorkspaceEntryDetailed(snapshot.workspaceHash, resolved);
    if (!compiled.ok && !sink.push(compiled.diagnostics)) break;
    if (compiled.ok) products.push(buildCandidateProduct(resolved, compiled));
  }
  return { reachableModules, products };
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
): CompileWorkspaceCandidateResult => {
  try {
    const prepared = prepareCompilationSnapshot(input);
    if (!prepared.ok) return workspaceFailure(prepared.diagnostics);
    const snapshot = prepared.value;
    const sink = createDiagnosticSink(snapshot.limits.maxDiagnostics);
    const entries = resolveCompilationEntries(snapshot);
    if (!entries.ok) return workspaceFailure(entries.diagnostics);
    const run = compileWorkspaceEntries(entries.value, snapshot, sink);
    if (sink.diagnostics.length < snapshot.limits.maxDiagnostics)
      reportOrphanModules(snapshot.workspace, run.reachableModules, sink);
    if (sink.diagnostics.length > 0) return workspaceFailure(sink.diagnostics);
    return deepFreeze({
      ok: true as const,
      workspace: snapshot.workspace,
      workspaceHash: snapshot.workspaceHash,
      products: run.products,
    });
  } catch {
    return workspaceFailure([
      errorDiagnostic('workspace.change.failure', 'Workspace change validation failed closed.'),
    ]);
  }
};
