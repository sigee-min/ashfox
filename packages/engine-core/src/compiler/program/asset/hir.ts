import { compareText, declFailure } from '@ashfox/internal-contracts';
import { deepFreeze, freeze } from '../../../immutable';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { WorkspaceCompilationClosure } from '../../../project/workspace/closure';
import { buildAssetAssembly } from './hir/assembly';
import { buildComponent } from './hir/component';
import { indexDesignDecl, resolveClosureDesigns } from './hir/design';
import { buildMotion } from './hir/motion';
import { buildRigContract, buildSkeleton, buildSocketContract } from './hir/rig';
import {
  createLowerScope,
  resolveAssemblySymbol,
  sortedRecord,
  uniqueSet,
  type AssemblyContext,
  type AssemblyEntry,
  type BuildState,
  type DesignOwner,
  type HirTables,
  type LowerScope,
} from './hir/scope';
import { buildSurface, buildSurfaceContract, resolveStyles } from './hir/surface';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  abortResult,
  directNames,
  nullRecord,
  type AssetHirResult,
  type AssetIssue,
  type AssetSymbolId,
  type AssetSymbolKind,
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
        `Import alias "${edge.alias}" is declared more than once.`,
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
        issue(
          file.identity.path,
          decl.span,
          'asset.duplicate-symbol',
          `Symbol "${decl.id}" is declared more than once.`,
        ),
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
        key: [file.identity.key, decl.kind, decl.id].join('\u0000'),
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
    resolveClosureDesigns(states, issue);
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
      resolve: (state, name, expected) =>
        resolveAssemblySymbol(states, issue, state, name, expected),
    };
    const byKind = new Map<AssetSymbolKind, { state: BuildState; entry: AssemblyEntry }[]>();
    const scopes = new Map<BuildState, LowerScope>();
    const modules = nullRecord<TypedAssetModule>();
    const symbols = nullRecord<AssetSymbolId>();
    for (const state of [...states.values()].sort((a, b) =>
      compareText(a.file.identity.key, b.file.identity.key),
    )) {
      scopes.set(state, createLowerScope(context, state));
      const sortedEntries = [...state.symbols.values()].sort((a, b) =>
        compareText(a.symbol.key, b.symbol.key),
      );
      const decls: AssetSymbolId[] = [];
      for (const entry of sortedEntries) {
        decls.push(entry.symbol);
        symbols[entry.symbol.key] = entry.symbol;
        const bucket = byKind.get(entry.symbol.kind) ?? [];
        bucket.push({ state, entry });
        byKind.set(entry.symbol.kind, bucket);
      }
      modules[state.file.identity.key] = {
        path: state.path,
        id: state.file.identity.unitName,
        imports: sortedRecord(state.imports),
        exports: sortedRecord([...state.exports].map(([k, v]) => [k, v.symbol] as const)),
        declarations: decls,
      };
    }
    const fill = <T extends { readonly symbol: AssetSymbolId }>(
      kind: AssetSymbolKind,
      target: Record<string, T>,
      build: (s: LowerScope, e: AssemblyEntry) => T | null,
    ) => {
      for (const item of byKind.get(kind) ?? []) {
        const val = build(scopes.get(item.state)!, item.entry);
        if (val) target[val.symbol.key] = val;
      }
    };
    fill('socket-contract', tables.socketContracts, buildSocketContract);
    fill('rig-contract', tables.rigs, buildRigContract);
    fill('skeleton', tables.skeletons, buildSkeleton);
    fill('surface-contract', tables.surfaceContracts, (s, e) =>
      e.declaration.kind === 'surface-contract' ? buildSurfaceContract(s, e, e.declaration) : null,
    );
    const resolveChart = resolveStyles(context, states, byKind.get('style') ?? []);
    fill('surface', tables.surfaces, (s, e) => buildSurface(s, e, resolveChart));
    fill('component', tables.components, buildComponent);
    fill('motion', tables.motions, buildMotion);
    fill('asset', tables.assets, buildAssetAssembly);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({
      ok: true as const,
      hir: deepFreeze({ rootPath: closure.root.identity.path, modules, symbols, ...tables }),
    });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return abortResult(diagnostics);
  }
};
