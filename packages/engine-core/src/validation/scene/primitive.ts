import type { CylinderNode, ProjectDocument, TaperNode, WedgeNode } from '../../model';
import type { FindingSink } from '../contract';
import { validateBoxBoundsAndInflate, validateBoxFaces } from './cube';

export const validateBoxPrimitive = (
  node: TaperNode | WedgeNode,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
): void => {
  validateBoxBoundsAndInflate(
    node.id,
    node.bounds,
    node.inflate,
    `${path}.bounds`,
    `${path}.inflate`,
    `${node.kind} bounds must have positive dimensions.`,
    add,
  );
  validateBoxFaces(node.faces, node, document, path, add);
};

export const validateTaper = (
  node: TaperNode,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
): void => {
  validateBoxPrimitive(node, document, path, add);
  if (node.topScale.some((s) => s < 0)) {
    add({
      code: 'value.invalid_scale',
      severity: 'error',
      message: 'Taper topScale components must be non-negative finite numbers.',
      path: `${path}.topScale`,
      entityIds: [node.id],
    });
  }
};

export const validateCylinder = (
  node: CylinderNode,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
): void => {
  if (node.radius < 0) {
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Cylinder radius must be non-negative.',
      path: `${path}.radius`,
      entityIds: [node.id],
    });
  }
  if (node.radiusTop < 0) {
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Cylinder radiusTop must be non-negative.',
      path: `${path}.radiusTop`,
      entityIds: [node.id],
    });
  }
  if (node.radius <= 0 && node.radiusTop <= 0) {
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Cylinder requires at least one positive end radius.',
      path: `${path}.radius`,
      entityIds: [node.id],
    });
  }
  if (node.height <= 0) {
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Cylinder height must be positive.',
      path: `${path}.height`,
      entityIds: [node.id],
    });
  }
  validateBoxFaces(node.faces, node, document, path, add);
};
