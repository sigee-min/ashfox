import {
  ARMOR_PIECE_RIG_NAME,
  isArmorPieceMetaSchema,
  isArmorRigContract,
  validateArmorClearance,
  validateArmorSlotForCanonicalRig,
} from '../../../hooks/armor/contract';
import type { HookMetaDecl } from '../../../hooks/contract';
import { parseHooksSource } from '../../../hooks/parse';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorkspaceCompilationClosure } from '../../../project/workspace/closure';
import type {
  TypedAssetAssembly,
  TypedAssetHir,
  TypedComponent,
  TypedRigContract,
} from './contract';

interface ParsedArmorPieceMeta {
  readonly fileKey: string;
  readonly filePath: string;
  readonly target?: string;
  readonly rig?: string;
  readonly slot?: string;
  readonly clearanceU?: number;
  readonly span: SourceSpan;
}

const armorDiagnostic = (
  path: string,
  span: SourceSpan,
  code: 'armor.unsupported-slot' | 'armor.rig-mismatch' | 'armor.clearance-violation',
  message: string,
): AssetDiagnostic => Object.freeze({ severity: 'error', path, span, code, message });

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
    else if (prop.name === 'clearance_u' && prop.value.kind === 'number') {
      clearanceU = prop.value.value;
    }
  }
  const span: SourceSpan = Object.freeze({ start: decl.span.start, end: decl.span.end });
  return Object.freeze({
    fileKey,
    filePath,
    ...(decl.target !== undefined ? { target: decl.target } : {}),
    ...(rig !== undefined ? { rig } : {}),
    ...(slot !== undefined ? { slot } : {}),
    ...(clearanceU !== undefined ? { clearanceU } : {}),
    span,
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
      if (isArmorPieceMetaSchema(decl.schema)) {
        metas.push(readArmorMetaDecl(file.identity.key, file.identity.path, decl));
      }
    }
  }
  return metas;
};

const validateArmorMetaEntry = (
  meta: ParsedArmorPieceMeta,
  rigsByName: ReadonlyMap<string, TypedRigContract>,
  out: AssetDiagnostic[],
): void => {
  if (meta.clearanceU !== undefined) {
    const clearanceIssue = validateArmorClearance(meta.clearanceU);
    if (clearanceIssue) {
      out.push(
        armorDiagnostic(meta.filePath, meta.span, clearanceIssue.code, clearanceIssue.message),
      );
    }
  }
  if (meta.rig === undefined || meta.slot === undefined) return;
  if (isArmorRigContract(meta.rig)) {
    const slotIssue = validateArmorSlotForCanonicalRig(meta.rig, meta.slot);
    if (slotIssue) {
      out.push(armorDiagnostic(meta.filePath, meta.span, slotIssue.code, slotIssue.message));
    }
    return;
  }
  const customRig = rigsByName.get(meta.rig);
  if (customRig === undefined) {
    out.push(
      armorDiagnostic(
        meta.filePath,
        meta.span,
        'armor.unsupported-slot',
        `ArmorPieceMeta references unknown rig contract "${meta.rig}" for slot "${meta.slot}".`,
      ),
    );
    return;
  }
  if (customRig.sockets[meta.slot] === undefined) {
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

const matchesConnectedComponent = (
  meta: ParsedArmorPieceMeta,
  rootKey: string,
  instanceId: string,
  component: TypedComponent,
): boolean => {
  if (
    meta.fileKey === rootKey &&
    (meta.target === instanceId || meta.target === component.symbol.name)
  ) {
    return true;
  }
  if (meta.fileKey === component.symbol.modulePath) {
    return meta.target === undefined || meta.target === component.symbol.name;
  }
  return false;
};

const reportComponentArmorMismatches = (
  rootKey: string,
  rootPath: string,
  instanceId: string,
  fromPort: string,
  span: SourceSpan,
  component: TypedComponent,
  hostRigName: string,
  metas: readonly ParsedArmorPieceMeta[],
  out: AssetDiagnostic[],
): void => {
  for (const meta of metas) {
    if (!matchesConnectedComponent(meta, rootKey, instanceId, component)) continue;
    if (meta.rig !== undefined && meta.rig !== hostRigName) {
      out.push(
        armorDiagnostic(
          rootPath,
          span,
          'armor.rig-mismatch',
          `Armor component "${component.symbol.name}" targets rig "${meta.rig}" but host model uses rig "${hostRigName}".`,
        ),
      );
    }
    if (meta.slot !== undefined && meta.slot !== fromPort) {
      out.push(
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

const checkAssemblyConnections = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  asset: TypedAssetAssembly,
  hostRigName: string,
  metas: readonly ParsedArmorPieceMeta[],
  out: AssetDiagnostic[],
): void => {
  const rootKey = closure.root.identity.key;
  const rootPath = closure.root.identity.path;
  const useByInstance = new Map(asset.uses.map((u) => [u.id, u]));
  for (const conn of asset.connections) {
    if (conn.fromInstance !== 'skeleton') continue;
    const use = useByInstance.get(conn.toInstance);
    const component = use === undefined ? undefined : hir.components[use.component.key];
    if (component === undefined) continue;
    reportComponentArmorMismatches(
      rootKey,
      rootPath,
      conn.toInstance,
      conn.fromPort,
      conn.span,
      component,
      hostRigName,
      metas,
      out,
    );
  }
};

const checkRootArmorMetas = (
  rootKey: string,
  hostRigName: string,
  metas: readonly ParsedArmorPieceMeta[],
  out: AssetDiagnostic[],
): void => {
  if (hostRigName === ARMOR_PIECE_RIG_NAME) return;
  for (const meta of metas) {
    if (meta.fileKey !== rootKey || meta.target !== undefined) continue;
    if (meta.rig === undefined || meta.rig === hostRigName) continue;
    out.push(
      armorDiagnostic(
        meta.filePath,
        meta.span,
        'armor.rig-mismatch',
        `ArmorPieceMeta targets rig "${meta.rig}" but host model uses rig "${hostRigName}".`,
      ),
    );
  }
};

const checkAssemblyArmorRigs = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  metas: readonly ParsedArmorPieceMeta[],
  out: AssetDiagnostic[],
): void => {
  const rootKey = closure.root.identity.key;
  for (const asset of Object.values(hir.assets)) {
    const skeleton = hir.skeletons[asset.skeleton.key];
    const hostRig = skeleton === undefined ? undefined : hir.rigs[skeleton.rig.key];
    if (hostRig === undefined) continue;
    const hostRigName = hostRig.symbol.name;
    checkRootArmorMetas(rootKey, hostRigName, metas, out);
    checkAssemblyConnections(closure, hir, asset, hostRigName, metas, out);
  }
};

/** Fail-closed compile-time validation for `ArmorPieceMeta` slot, rig, and clearance contracts. */
export const checkArmorContracts = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
  out: AssetDiagnostic[],
): void => {
  const metas = extractArmorPieceMetas(closure);
  if (metas.length === 0) return;
  const rigsByName = new Map<string, TypedRigContract>(
    Object.values(hir.rigs).map((rig) => [rig.symbol.name, rig]),
  );
  for (const meta of metas) validateArmorMetaEntry(meta, rigsByName, out);
  checkAssemblyArmorRigs(closure, hir, metas, out);
};
