import { isExpressionVariantNode } from '../../model/expression';
import type { ProjectDocument, SceneNode } from '../../model';
import { isNonEmptyString, validateTransform } from '../shared/value';
import type { FindingSink, IdRegistrar, InvariantCode } from '../contract';
import { validateCube } from './cube';
import { validatePlane } from './plane';
import { validateBoxPrimitive, validateCylinder, validateTaper } from './primitive';

type ErrorSink = (code: InvariantCode, message: string, path: string, ...ids: string[]) => void;

const errorSink =
  (add: FindingSink): ErrorSink =>
  (code, message, path, ...entityIds) =>
    add({ code, severity: 'error', message, path, entityIds });

const validateRoots = (document: ProjectDocument, err: ErrorSink): ReadonlySet<string> => {
  const { nodes, roots } = document.scene;
  const rootSet = new Set<string>();
  for (const [index, rootId] of roots.entries()) {
    if (rootSet.has(rootId))
      err(
        'scene.root_duplicate',
        `Root "${rootId}" appears more than once.`,
        `scene.roots[${index}]`,
        rootId,
      );
    rootSet.add(rootId);
    const root = nodes[rootId];
    if (!root)
      err(
        'scene.root_missing',
        `Root "${rootId}" does not resolve to a scene node.`,
        `scene.roots[${index}]`,
        rootId,
      );
    else if (root.parentId !== null)
      err(
        'scene.root_parent',
        'Root nodes must have parentId set to null.',
        `scene.nodes.${rootId}.parentId`,
        rootId,
      );
  }
  return rootSet;
};

const validateParent = (
  node: SceneNode,
  path: string,
  nodes: ProjectDocument['scene']['nodes'],
  rootSet: ReadonlySet<string>,
  err: ErrorSink,
): void => {
  if (node.parentId === null) {
    if (!rootSet.has(node.id))
      err(
        'scene.root_membership',
        'Every parentless node must appear in scene.roots.',
        `${path}.parentId`,
        node.id,
      );
    return;
  }
  const parent = nodes[node.parentId];
  if (!parent)
    err(
      'scene.parent_missing',
      `Parent "${node.parentId}" does not exist.`,
      `${path}.parentId`,
      node.id,
      node.parentId,
    );
  else if (parent.kind !== 'bone')
    err(
      'scene.parent_not_bone',
      'Scene nodes may only be parented to bones.',
      `${path}.parentId`,
      node.id,
      node.parentId,
    );
  if (rootSet.has(node.id))
    err('scene.root_membership', 'Parented nodes cannot appear in scene.roots.', path, node.id);
};

const validateAcyclicHierarchy = (
  nodes: ProjectDocument['scene']['nodes'],
  err: ErrorSink,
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
    if (nodeId !== null && trail.has(nodeId))
      err(
        'scene.parent_cycle',
        `Scene hierarchy contains a cycle at "${nodeId}".`,
        `scene.nodes.${nodeId}.parentId`,
        nodeId,
      );
    for (const id of trail) visited.add(id);
  }
};

export const validateScene = (
  document: ProjectDocument,
  add: FindingSink,
  registerId: IdRegistrar,
): void => {
  const err = errorSink(add);
  const { nodes } = document.scene;
  const rootSet = validateRoots(document, err);
  for (const [nodeKey, node] of Object.entries(nodes)) {
    const path = `scene.nodes.${nodeKey}`;
    registerId(node.id, path);
    if (nodeKey !== node.id)
      err(
        'identity.key_mismatch',
        `Scene map key "${nodeKey}" does not match node ID "${node.id}".`,
        path,
        node.id,
      );
    if (!isNonEmptyString(node.name))
      err(
        'document.required_value',
        'Scene node names must be non-empty.',
        `${path}.name`,
        node.id,
      );
    validateTransform(
      node.transform,
      `${path}.transform`,
      add,
      node.id,
      isExpressionVariantNode(node),
    );
    validateParent(node, path, nodes, rootSet, err);
    if (node.kind === 'cube') validateCube(node, document, path, add);
    else if (node.kind === 'plane') validatePlane(node, document, path, add);
    else if (node.kind === 'taper') validateTaper(node, document, path, add);
    else if (node.kind === 'wedge') validateBoxPrimitive(node, document, path, add);
    else if (node.kind === 'cylinder') validateCylinder(node, document, path, add);
  }
  validateAcyclicHierarchy(nodes, err);
};
