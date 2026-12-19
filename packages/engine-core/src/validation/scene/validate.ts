import { isExpressionVariantNode } from '../../model/expression';
import type { ProjectDocument } from '../../model';
import { isNonEmptyString, validateTransform } from '../shared/value';
import type { FindingSink, IdRegistrar } from '../contract';
import { validateCube } from './cube';
import { validatePlane } from './plane';
import { validateBoxPrimitive, validateCylinder, validateTaper } from './primitive';

const validateRoots = (document: ProjectDocument, add: FindingSink): ReadonlySet<string> => {
  const { nodes, roots } = document.scene;
  const rootSet = new Set<string>();
  for (const [index, rootId] of roots.entries()) {
    if (rootSet.has(rootId)) {
      add({
        code: 'scene.root_duplicate',
        severity: 'error',
        message: `Root "${rootId}" appears more than once.`,
        path: `scene.roots[${index}]`,
        entityIds: [rootId],
      });
    }
    rootSet.add(rootId);
    const root = nodes[rootId];
    if (!root) {
      add({
        code: 'scene.root_missing',
        severity: 'error',
        message: `Root "${rootId}" does not resolve to a scene node.`,
        path: `scene.roots[${index}]`,
        entityIds: [rootId],
      });
    } else if (root.parentId !== null) {
      add({
        code: 'scene.root_parent',
        severity: 'error',
        message: 'Root nodes must have parentId set to null.',
        path: `scene.nodes.${rootId}.parentId`,
        entityIds: [rootId],
      });
    }
  }
  return rootSet;
};

const validateAcyclicHierarchy = (
  nodes: ProjectDocument['scene']['nodes'],
  add: FindingSink,
): void => {
  const visited = new Set<string>();
  for (const start of Object.keys(nodes)) {
    if (visited.has(start)) continue;
    const trail = new Set<string>();
    let nodeId: string | null = start;
    while (nodeId !== null && !visited.has(nodeId) && !trail.has(nodeId)) {
      trail.add(nodeId);
      nodeId = nodes[nodeId]?.parentId ?? null;
    }
    if (nodeId !== null && trail.has(nodeId)) {
      add({
        code: 'scene.parent_cycle',
        severity: 'error',
        message: `Scene hierarchy contains a cycle at "${nodeId}".`,
        path: `scene.nodes.${nodeId}.parentId`,
        entityIds: [nodeId],
      });
    }
    for (const id of trail) visited.add(id);
  }
};

export const validateScene = (
  document: ProjectDocument,
  add: FindingSink,
  registerId: IdRegistrar,
): void => {
  const { nodes } = document.scene;
  const rootSet = validateRoots(document, add);
  for (const [nodeKey, node] of Object.entries(nodes)) {
    const path = `scene.nodes.${nodeKey}`;
    registerId(node.id, path);
    if (nodeKey !== node.id) {
      add({
        code: 'identity.key_mismatch',
        severity: 'error',
        message: `Scene map key "${nodeKey}" does not match node ID "${node.id}".`,
        path,
        entityIds: [node.id],
      });
    }
    if (!isNonEmptyString(node.name)) {
      add({
        code: 'document.required_value',
        severity: 'error',
        message: 'Scene node names must be non-empty.',
        path: `${path}.name`,
        entityIds: [node.id],
      });
    }
    validateTransform(
      node.transform,
      `${path}.transform`,
      add,
      node.id,
      isExpressionVariantNode(node),
    );
    if (
      node.kind === 'locator' &&
      node.ignoreInheritedScale !== undefined &&
      typeof node.ignoreInheritedScale !== 'boolean'
    ) {
      add({
        code: 'document.required_value',
        severity: 'error',
        message: 'Locator ignoreInheritedScale must be a boolean.',
        path: `${path}.ignoreInheritedScale`,
        entityIds: [node.id],
      });
    }
    if (node.parentId === null) {
      if (!rootSet.has(node.id)) {
        add({
          code: 'scene.root_membership',
          severity: 'error',
          message: 'Every parentless node must appear in scene.roots.',
          path: `${path}.parentId`,
          entityIds: [node.id],
        });
      }
    } else {
      const parent = nodes[node.parentId];
      if (!parent) {
        add({
          code: 'scene.parent_missing',
          severity: 'error',
          message: `Parent "${node.parentId}" does not exist.`,
          path: `${path}.parentId`,
          entityIds: [node.id, node.parentId],
        });
      } else if (parent.kind !== 'bone') {
        add({
          code: 'scene.parent_not_bone',
          severity: 'error',
          message: 'Scene nodes may only be parented to bones.',
          path: `${path}.parentId`,
          entityIds: [node.id, node.parentId],
        });
      }
      if (rootSet.has(node.id)) {
        add({
          code: 'scene.root_membership',
          severity: 'error',
          message: 'Parented nodes cannot appear in scene.roots.',
          path,
          entityIds: [node.id],
        });
      }
    }
    if (node.kind === 'cube') validateCube(node, document, path, add);
    else if (node.kind === 'plane') validatePlane(node, document, path, add);
    else if (node.kind === 'taper') validateTaper(node, document, path, add);
    else if (node.kind === 'wedge') validateBoxPrimitive(node, document, path, add);
    else if (node.kind === 'cylinder') validateCylinder(node, document, path, add);
    else if (node.kind !== 'bone' && node.kind !== 'locator') {
      add({
        code: 'scene.invalid_kind',
        severity: 'error',
        message: `Unsupported scene node kind "${String((node as { kind: unknown }).kind)}".`,
        path: `${path}.kind`,
        entityIds: [nodeKey],
      });
    }
  }
  validateAcyclicHierarchy(nodes, add);
};
