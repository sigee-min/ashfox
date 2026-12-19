import { cross3 } from '../../math/vec3';
import {
  PLANE_FACE_DIRECTIONS,
  isSurfacePixelDensity,
  type CubeFace,
  type PlaneFaceDirection,
  type PlaneNode,
  type ProjectDocument,
} from '../../model';
import { isNonEmptyString, validateVec } from '../shared/value';
import type { FindingSink } from '../contract';
import { validateFaceRecord } from './cube';

type PlaneBasis = PlaneNode['basis'];
type SurfaceDensity = ProjectDocument['settings']['surfacePixelDensity'];

const isLatticeSpan = (size: number, density: SurfaceDensity): boolean => {
  if (!isSurfacePixelDensity(density) || !Number.isFinite(size) || size <= 0) return false;
  const scaled = size * density;
  const rounded = Math.round(scaled);
  return rounded > 0 && Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) <= 1e-9;
};

const isSignedAxisVector = (value: readonly number[]): boolean =>
  value.length === 3 &&
  value.filter((entry) => entry !== 0).length === 1 &&
  value.every((entry) => entry === -1 || entry === 0 || entry === 1);

const isValidBasis = (basis: PlaneBasis): boolean => {
  if (![basis.normal, basis.uAxis, basis.vAxis].every(isSignedAxisVector)) return false;
  const cross = cross3(basis.uAxis, basis.vAxis);
  return (
    cross[0] === basis.normal[0] && cross[1] === basis.normal[1] && cross[2] === basis.normal[2]
  );
};

const validatePlaneShape = (
  plane: PlaneNode,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
): void => {
  validateVec(plane.size, 2, `${path}.size`, add, plane.id);
  const density = document.settings.surfacePixelDensity;
  if (!plane.size.every((size) => isLatticeSpan(size, density))) {
    add({
      code: 'plane.invalid_size',
      severity: 'error',
      message: 'Plane size must contain two positive project-lattice spans.',
      path: `${path}.size`,
      entityIds: [plane.id],
    });
  }
  if (plane.sidedness !== 'front' && plane.sidedness !== 'double') {
    add({
      code: 'plane.invalid_sidedness',
      severity: 'error',
      message: 'Plane sidedness must be front or double.',
      path: `${path}.sidedness`,
      entityIds: [plane.id],
    });
  }
  if (!isNonEmptyString(plane.coverageId)) {
    add({
      code: 'plane.invalid_coverage',
      severity: 'error',
      message: 'Plane coverageId must be non-empty.',
      path: `${path}.coverageId`,
      entityIds: [plane.id],
    });
  }
  if (!plane.basis || !isValidBasis(plane.basis)) {
    add({
      code: 'plane.invalid_face',
      severity: 'error',
      message: 'Plane basis must be a signed right-handed axis frame with u×v equal to normal.',
      path: `${path}.basis`,
      entityIds: [plane.id],
    });
  }
};

export const validatePlane = (
  plane: PlaneNode,
  document: ProjectDocument,
  path: string,
  add: FindingSink,
): void => {
  validatePlaneShape(plane, document, path, add);
  const faces = plane.faces as Partial<Record<PlaneFaceDirection, CubeFace>>;
  for (const direction of PLANE_FACE_DIRECTIONS) {
    validateFaceRecord(
      faces[direction],
      direction,
      plane,
      document,
      path,
      'plane',
      add,
      (face, facePath) => {
        const expectedEnabled = direction === 'front' || plane.sidedness === 'double';
        if (face.enabled !== expectedEnabled) {
          add({
            code: 'plane.invalid_face',
            severity: 'error',
            message: `${direction} face enabled does not match plane sidedness.`,
            path: `${facePath}.enabled`,
            entityIds: [plane.id],
          });
        }
      },
    );
  }
};
