import { compareText, declFailure } from '@ashfox/internal-contracts';
import { deepFreeze, freeze } from '../../../immutable';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { WorkspaceCompilationClosure } from '../../../project/workspace/closure';
import { buildMotion } from './hir/motion';
import { buildTrackGroup } from './hir/motion/channels';
import { buildModulePose } from './hir/motion/poses';
import type { ModulePose, TypedTrackGroup } from './hir/motion/scope';
import {
  buildAssetAssembly,
  buildRigContract,
  buildSkeleton,
  buildSocketContract,
} from './hir/rig';
import {
  addReference,
  createLowerScope,
  dupMsg,
  indexDesignDecl,
  resolveAssemblySymbol,
  resolveClosureDesigns,
  uniqueSet,
  type AssemblyContext,
  type AssemblyEntry,
  type BuildState,
  type DesignOwner,
  type HirTables,
  type LowerScope,
} from './hir/scope';
import { buildComponent, buildSurface, buildSurfaceContract, resolveStyles } from './hir/surface';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  abortResult,
  declarationKey,
  directNames,
  nullRecord,
  type AssetHirResult,
  type AssetIssue,
  type AssetSymbolId,
  type AssetSymbolKind,
  type HirReferences,
  type TypedAssetModule,
} from './ir';

const indexClosureStates = (
  closure: WorkspaceCompilationClosure,
  issue: AssetIssue,
): ReadonlyMap<string, BuildState> => {
  const edgeMaps = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    let aliases = edgeMaps.get(edge.importer.key);
    if (!aliases) edgeMaps.set(edge.importer.key, (aliases = new Map()));
    if (aliases.has(edge.alias))
      issue(
        edge.importer.path,
        { start: edge.source.start, end: edge.source.end },
        'asset.duplicate-import-alias',
        dupMsg('Import alias')(edge.alias),
      );
    aliases.set(edge.alias, edge.target.key);
  }
  let declarations = 0;
  const designBudget = { fields: 0 };
  const states = new Map<string, BuildState>();
  for (const file of closure.files) {
    const imports = edgeMaps.get(file.identity.key) ?? new Map<string, string>();
    const symbols = new Map<string, AssemblyEntry>();
    const exports = new Map<string, AssemblyEntry>();
    const designs = new Map<string, DesignOwner>();
    const names = new Set<string>();
    for (const decl of file.unit.declarations) {
      uniqueSet(names, decl.id, () =>
        issue(file.identity.path, decl.span, 'asset.duplicate-symbol', dupMsg('Symbol')(decl.id)),
      );
      if (decl.kind === 'design') {
        designs.set(decl.id, indexDesignDecl(file, decl, designBudget, issue));
        if (imports.has(decl.id))
          issue(
            file.identity.path,
            decl.span,
            'asset.design-namespace',
            `Design "${decl.id}" conflicts with an import alias.`,
          );
        continue;
      }
      if (++declarations > ASSET_BUDGET.declarations) {
        issue(
          file.identity.path,
          decl.span,
          'asset.declaration-limit',
          'Selected asset closure exceeds the declaration budget.',
        );
        throw new AssetBudgetAbort();
      }
      const symbol: AssetSymbolId = {
        modulePath: file.identity.key,
        name: decl.id,
        kind: decl.kind,
        ...(decl.kind === 'socket-contract' && decl.role && { socketRole: decl.role }),
        key: declarationKey(file.identity.key, decl.kind, decl.id),
      };
      const entry: AssemblyEntry = { symbol, declaration: decl, path: file.identity.path };
      symbols.set(decl.id, entry);
      if (decl.exported) exports.set(decl.id, entry);
    }
    states.set(file.identity.key, {
      path: file.identity.path,
      file,
      imports,
      direct: directNames(file),
      symbols,
      exports,
      designs,
    });
  }
  return states;
};

export const buildAssetHir = (closure: WorkspaceCompilationClosure): AssetHirResult => {
  const diagnostics: AssetDiagnostic[] = [];
  let treeNodes = 0;
  let treeLimitReported = false;
  const issue: AssetIssue = (path, span, code, message, hint, details) => {
    if (diagnostics.length >= ASSET_BUDGET.diagnostics) throw new AssetBudgetAbort();
    diagnostics.push(
      freeze({
        ...declFailure(code, message, span, details),
        path,
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  };
  try {
    if (closure.files.length > ASSET_BUDGET.files) {
      issue(
        closure.root.identity.path,
        closure.root.unit.span,
        'asset.file-limit',
        'Selected asset closure exceeds the file budget.',
      );
      throw new AssetBudgetAbort();
    }
    const states = indexClosureStates(closure, issue);
    const rootState = states.get(closure.root.identity.key);
    if (!rootState) throw new TypeError('Sealed closure omitted its root state.');
    const references: HirReferences = {
      dependencies: new Map(),
      aliases: new Map([...states.keys()].map((key) => [key, new Set<string>()])),
    };
    resolveClosureDesigns(states, references, issue);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    if (rootState.file.unit.kind !== 'asset')
      issue(
        rootState.path,
        rootState.file.unit.span,
        'asset.root-unit',
        'A selected workspace entry must be an asset source unit.',
      );
    const root = rootState.exports.get(closure.build.entryName);
    const rootAsset = root?.symbol.kind === 'asset' ? root : undefined;
    if (!rootAsset)
      issue(
        rootState.path,
        rootState.file.unit.span,
        'asset.root-export',
        `Selected entry must export asset "${closure.build.entryName}".`,
      );
    const rootAssets = [...rootState.symbols.values()].filter((e) => e.symbol.kind === 'asset');
    if (
      rootAsset &&
      (rootAssets.length !== 1 || rootAssets[0]!.symbol.key !== rootAsset.symbol.key)
    )
      issue(
        rootState.path,
        rootState.file.unit.span,
        'asset.root-export',
        'A selected source unit contains exactly the selected exported asset entry.',
      );
    const tables: HirTables = {
      socketContracts: nullRecord(),
      rigs: nullRecord(),
      skeletons: nullRecord(),
      surfaceContracts: nullRecord(),
      surfaces: nullRecord(),
      components: nullRecord(),
      motions: nullRecord(),
      assets: nullRecord(),
    };
    const context: AssemblyContext = {
      issue,
      errorCount: () => diagnostics.length,
      tables,
      chargeTree: (path, span, count) => {
        treeNodes += count;
        if (treeNodes <= ASSET_BUDGET.treeNodes) return;
        if (!treeLimitReported) {
          treeLimitReported = true;
          issue(
            path,
            span,
            'asset.tree-limit',
            'Selected asset closure exceeds the semantic tree budget.',
          );
        }
        throw new AssetBudgetAbort();
      },
      reference: (owner, target) => addReference(references, owner.symbol.key, target.key),
      resolve: (owner, name, expected) =>
        resolveAssemblySymbol(states, references, issue, owner, name, expected),
    };
    const byKind = new Map<AssetSymbolKind, { state: BuildState; entry: AssemblyEntry }[]>();
    const modules = nullRecord<TypedAssetModule>();
    for (const state of [...states.values()].sort((a, b) =>
      compareText(a.file.identity.key, b.file.identity.key),
    )) {
      const sortedEntries = [...state.symbols.values()].sort((a, b) =>
        compareText(a.symbol.key, b.symbol.key),
      );
      for (const entry of sortedEntries) {
        const bucket = byKind.get(entry.symbol.kind) ?? [];
        bucket.push({ state, entry });
        byKind.set(entry.symbol.kind, bucket);
      }
      modules[state.file.identity.key] = {
        path: state.path,
        imports: Object.assign(
          nullRecord<string>(),
          Object.fromEntries([...state.imports].sort(([a], [b]) => compareText(a, b))),
        ),
      };
    }
    const fill = <T>(
      kind: AssetSymbolKind,
      target: Record<string, T>,
      build: (s: LowerScope, e: AssemblyEntry) => T | null,
    ) => {
      for (const { state, entry } of byKind.get(kind) ?? []) {
        const val = build(createLowerScope(context, state, entry), entry);
        if (val !== null) target[entry.symbol.key] = val;
      }
    };
    fill('socket-contract', tables.socketContracts, buildSocketContract);
    fill('rig-contract', tables.rigs, buildRigContract);
    fill('skeleton', tables.skeletons, buildSkeleton);
    fill('surface-contract', tables.surfaceContracts, (s, e) =>
      e.declaration.kind === 'surface-contract' ? buildSurfaceContract(s, e, e.declaration) : null,
    );
    const resolveChart = resolveStyles(context, byKind.get('style') ?? []);
    fill('surface', tables.surfaces, (s, e) => buildSurface(s, e, resolveChart));
    fill('component', tables.components, buildComponent);
    const poses = nullRecord<ModulePose>();
    fill('pose', poses, buildModulePose);
    const trackGroups = nullRecord<TypedTrackGroup>();
    fill('tracks', trackGroups, buildTrackGroup);
    fill('motion', tables.motions, (s, e) => buildMotion(s, e, poses, trackGroups));
    fill('asset', tables.assets, buildAssetAssembly);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({
      ok: true as const,
      references,
      hir: deepFreeze({
        rootPath: closure.root.identity.path,
        modules,
        ...tables,
      }),
    });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return abortResult(diagnostics);
  }
};
