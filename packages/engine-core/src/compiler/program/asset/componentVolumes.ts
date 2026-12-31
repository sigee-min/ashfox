import type { HookSourceUnit, PlacedVolumes } from '../../../hooks/contract';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { WorkspaceCompilationFile } from '../../../project/workspace/closure';
import type {
  InstantiatedAssetIr,
  InstantiatedGeometryNode,
  TypedAssetHir,
  TypedGeometryStatement,
} from './ir';

const declaredBones = (statements: readonly TypedGeometryStatement[]): readonly string[] =>
  statements.flatMap((stmt) => {
    if (stmt.kind === 'typed-geometry-mirror') return [stmt.targetId];
    if (stmt.kind !== 'typed-geometry-block') return [];
    const own = stmt.keyword === 'bone' ? [stmt.id] : [];
    return [...own, ...declaredBones(stmt.statements)];
  });

/** A bone the use does not bind to a joint is its own geometry node, `<use>/.../<bone>`. */
const geometryBone = (
  nodes: readonly InstantiatedGeometryNode[],
  name: string,
): string | undefined => {
  for (const node of nodes) {
    if (node.kind === 'bone' && node.id.endsWith('/' + name)) return node.id;
    const nested = geometryBone(node.children, name);
    if (nested) return nested;
  }
  return undefined;
};

export type HookedFile = WorkspaceCompilationFile & { readonly hooks: HookSourceUnit };

/**
 * Places one copy of each component volume per use, on the bone that carries the geometry of
 * that use. A bone name is checked at the declaration, whether or not a model uses it.
 */
export const placeComponentVolumes = (
  files: readonly HookedFile[],
  hir: TypedAssetHir,
  ir: InstantiatedAssetIr,
) => {
  const issues: AssetDiagnostic[] = [];
  const placed: PlacedVolumes[] = [];
  const asset = Object.values(hir.assets).find((a) => a.symbol.key === ir.asset.key)!;
  for (const { identity, hooks } of files) {
    const volumes: PlacedVolumes['volumes'][number][] = [];
    for (const { component: owner, ...volume } of hooks.componentVolumes) {
      const component = Object.values(hir.components).find(
        (c) => c.symbol.modulePath === identity.key && c.symbol.name === owner,
      )!;
      const bone = volume.parent?.kind === 'bone' ? volume.parent.id : undefined;
      if (!bone || !declaredBones(component.geometry).includes(bone)) {
        issues.push({
          severity: 'error',
          code: 'hooks.unknown-parent',
          message: `Volume "${volume.id}" must name a geometry bone of component "${owner}".`,
          path: identity.path,
          span: volume.span,
        });
        continue;
      }
      const bound = component.jointBindings.find((b) => b.geometryBone === bone)?.rigJoint;
      for (const use of asset.uses) {
        if (use.component.key !== component.symbol.key) continue;
        const instance = ir.instances.find((i) => i.id === use.id)!;
        volumes.push({
          ...volume,
          id: `${use.id}/${volume.id}`,
          parent: { kind: 'bone', id: bound ?? geometryBone(instance.geometry, bone)! },
        });
      }
    }
    if (volumes.length) placed.push({ path: identity.path, volumes });
  }
  return { issues, placed };
};
