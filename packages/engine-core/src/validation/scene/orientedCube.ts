import type { CubeNode } from '../../model';
import { exactCornerDigest } from '../../exactGeometry';
import type { FindingSink } from '../contract';
import { EPSILON } from '../shared/value';

type OrientedCube = Extract<CubeNode, { geometryMode: 'oriented-box' }>;

const MAX_EXACT_CORNER_CHARACTERS = 1024;

const hasBoundedExactCorners = (
  corners: OrientedCube['orientedBox']['cornerNumerators'],
): boolean => {
  if (corners.length !== 8) return false;
  let remainingCharacters = MAX_EXACT_CORNER_CHARACTERS;
  for (const corner of corners) {
    if (corner === undefined || corner.length !== 3) return false;
    for (const entry of corner) {
      if (entry === undefined) return false;
      remainingCharacters -= entry.length;
      if (remainingCharacters < 0 || !/^-?\d+$/.test(entry)) return false;
    }
  }
  return true;
};

export const validateOrientedCubeAuthority = (
  cube: OrientedCube,
  path: string,
  add: FindingSink,
): void => {
  if (
    cube.transform.rotation.some((value) => Math.abs(value) > EPSILON) ||
    cube.transform.pivot.some((value) => Math.abs(value) > EPSILON)
  )
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Oriented geometry owns its rotation and pivot; node transform must be zero.',
      path: `${path}.transform`,
      entityIds: [cube.id],
    });
  const exact = cube.orientedBox;
  if (
    !Number.isSafeInteger(exact.cornerDenominator) ||
    exact.cornerDenominator <= 0 ||
    !hasBoundedExactCorners(exact.cornerNumerators) ||
    new Set(exact.cornerNumerators.map((corner) => corner.join(','))).size !== 8 ||
    exactCornerDigest(exact.cornerDenominator, exact.cornerNumerators) !== exact.cornerDigest
  )
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Oriented exact corners or their digest are invalid.',
      path: `${path}.orientedBox.cornerDigest`,
      entityIds: [cube.id],
    });
  if (
    cube.inflate !== 0 ||
    cube.mirror ||
    cube.boxUv ||
    cube.transform.scale.some((value) => Math.abs(value - 1) > EPSILON)
  )
    add({
      code: 'cube.invalid_bounds',
      severity: 'error',
      message: 'Oriented compiler geometry forbids inflate, mirror, box UV, and scale.',
      path: `${path}.geometryMode`,
      entityIds: [cube.id],
    });
};
