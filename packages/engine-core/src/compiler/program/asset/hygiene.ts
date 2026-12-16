import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { WorkspaceCompilationClosure } from '../../../project/workspace/closure';
import type { AssetSymbolId, TypedAssetHir } from './contract';
import { checkArmorContracts } from './armorValidation';
import { collectFileRefs, declarationKey } from './hygieneWalk';

const diagnostic = (
  path: string,
  declSpan: AssetDiagnostic['span'],
  code: string,
  message: string,
): AssetDiagnostic => Object.freeze({ severity: 'error', path, span: declSpan, code, message });

const importAliasMap = (closure: WorkspaceCompilationClosure): Map<string, Map<string, string>> => {
  const result = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    const aliases = result.get(edge.importer.key) ?? new Map<string, string>();
    aliases.set(edge.alias, edge.target.key);
    result.set(edge.importer.key, aliases);
  }
  return result;
};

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

const indexReferences = (closure: WorkspaceCompilationClosure) => {
  const imports = importAliasMap(closure);
  const symbols = new Map<string, Map<string, string>>();
  const roots = new Set<string>();
  for (const file of closure.files) {
    const locals = new Map<string, string>();
    symbols.set(file.identity.key, locals);
    for (const decl of file.unit.declarations) {
      const id = decl.id;
      const key = declarationKey(file.identity.key, decl.kind, id);
      locals.set(id, key);
      if (decl.kind === 'design' && decl.checks.length) roots.add(key);
    }
  }
  const dependencies = new Map<string, ReadonlySet<string>>();
  const aliases = new Map<string, ReadonlySet<string>>();
  for (const file of closure.files) {
    const key = file.identity.key;
    const fileImports = imports.get(key) ?? new Map<string, string>();
    aliases.set(key, collectFileRefs(file, fileImports, symbols, dependencies));
  }
  const { unit, identity } = closure.root;
  if (unit.kind === 'asset' && unit.look.preset.kind === 'design') {
    const preset = unit.look.preset;
    const target = imports.get(identity.key)?.get(preset.alias);
    const look = target && symbols.get(target)?.get(preset.design);
    if (look) roots.add(look);
  }
  return { roots, dependencies, aliases };
};

const collectReachableSymbols = (
  hir: TypedAssetHir,
  index: ReturnType<typeof indexReferences>,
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

const checkUnusedImports = (
  closure: WorkspaceCompilationClosure,
  aliases: ReadonlyMap<string, ReadonlySet<string>>,
  out: AssetDiagnostic[],
): void => {
  for (const file of closure.files) {
    const used = aliases.get(file.identity.key)!;
    for (const imp of file.unit.imports) {
      if (used.has(imp.alias)) continue;
      out.push(
        diagnostic(
          file.identity.path,
          imp.span,
          'asset.unused-import',
          `Import alias "${imp.alias}" ("${imp.path}") is unused; remove it or reference an exported declaration.`,
        ),
      );
    }
  }
};

const checkUnusedDeclarations = (
  closure: WorkspaceCompilationClosure,
  reachable: ReadonlySet<string>,
  out: AssetDiagnostic[],
): void => {
  for (const file of closure.files) {
    const isRoot = file.identity.key === closure.root.identity.key;
    for (const decl of file.unit.declarations) {
      const id = decl.id;
      const symKey = declarationKey(file.identity.key, decl.kind, id);
      if (reachable.has(symKey)) continue;
      if (isRoot && decl.kind !== 'asset') {
        out.push(
          diagnostic(
            file.identity.path,
            decl.span,
            'asset.unused-declaration',
            `Declaration "${id}" in asset entry "${file.identity.path}" is unused; remove it or move reusable declarations into a module.`,
          ),
        );
      } else if (!isRoot && !decl.exported) {
        out.push(
          diagnostic(
            file.identity.path,
            decl.span,
            'asset.unused-declaration',
            `Private declaration "${id}" in module "${file.identity.path}" is unused; remove it or export it for reuse.`,
          ),
        );
      }
    }
  }
};

/** Enforce compile-time codebase hygiene: no dead imports or declarations. */
export const checkAssetHygiene = (
  closure: WorkspaceCompilationClosure,
  hir: TypedAssetHir,
): readonly AssetDiagnostic[] => {
  const out: AssetDiagnostic[] = [];
  const index = indexReferences(closure);
  checkArmorContracts(closure, hir, out, (file, { symbol }) => {
    index.roots.add(symbol.key);
    const edge = closure.imports.find(
      (e) => e.importer.key === file && e.target.key === symbol.modulePath,
    );
    if (edge) index.aliases.set(file, new Set([...(index.aliases.get(file) ?? []), edge.alias]));
  });
  const reachable = collectReachableSymbols(hir, index);
  checkUnusedImports(closure, index.aliases, out);
  checkUnusedDeclarations(closure, reachable, out);
  return out;
};
