import type { ProjectForwardDirection, Vec3 } from '../model/identity';
const PROJECT_SIGNED_VIEWS = Object.freeze([
  'front',
  'rear',
  'left',
  'right',
  'up',
  'down',
] as const);
export type ProjectSignedView = (typeof PROJECT_SIGNED_VIEWS)[number];
export type ProjectAxisVector = Vec3;

interface ProjectViewFrame {
  /** Screen-right axis; always exactly cross × depth. */
  readonly inline: ProjectAxisVector;
  readonly cross: ProjectAxisVector;
  /** Camera position is on this positive axis and looks toward its negative. */
  readonly depth: ProjectAxisVector;
}

type HorizontalAxis = readonly [axis: 0 | 2, sign: -1 | 1];
type UpAxis = readonly [axis: 1, sign: 1];

interface FrameBasis {
  readonly forward: HorizontalAxis;
  readonly up: UpAxis;
  readonly right: HorizontalAxis;
}

const UP_AXIS: UpAxis = Object.freeze([1, 1] as const);
const frameBasis = (forward: HorizontalAxis, right: HorizontalAxis): FrameBasis =>
  Object.freeze({ forward: Object.freeze(forward), up: UP_AXIS, right: Object.freeze(right) });

const FRAME_BY_FORWARD: Readonly<Record<ProjectForwardDirection, FrameBasis>> = {
  north: frameBasis([2, -1], [0, 1]),
  south: frameBasis([2, 1], [0, -1]),
  east: frameBasis([0, 1], [2, 1]),
  west: frameBasis([0, -1], [2, -1]),
};

/** Canonical outward-forward, model-right and up signed cardinal axes. */
export const projectCardinalBasis = (forward: ProjectForwardDirection): FrameBasis =>
  FRAME_BY_FORWARD[forward];

const frozenVector = (value: Vec3): ProjectAxisVector => Object.freeze(value);

const axisVector = ([axis, sign]: HorizontalAxis | UpAxis): ProjectAxisVector => {
  const vector: [number, number, number] = [0, 0, 0];
  vector[axis] = sign;
  return frozenVector(vector);
};

const negateVector = (value: ProjectAxisVector): ProjectAxisVector =>
  frozenVector([-value[0], -value[1], -value[2]]);

const projectWorldBasis = (
  forward: ProjectForwardDirection,
): Readonly<Record<'longitudinal' | 'transverse' | 'vertical', ProjectAxisVector>> => {
  const basis = projectCardinalBasis(forward);
  return Object.freeze({
    longitudinal: axisVector(basis.forward),
    transverse: axisVector(basis.right),
    vertical: axisVector(basis.up),
  });
};

/** Closed signed orthographic frame shared by proof, renderer, and capture. */
export const projectSignedViewFrame = (
  forward: ProjectForwardDirection,
  view: ProjectSignedView,
): Readonly<ProjectViewFrame> => {
  const basis = projectWorldBasis(forward);
  if (view === 'front')
    return Object.freeze({
      inline: negateVector(basis.transverse),
      cross: basis.vertical,
      depth: basis.longitudinal,
    });
  if (view === 'rear')
    return Object.freeze({
      inline: basis.transverse,
      cross: basis.vertical,
      depth: negateVector(basis.longitudinal),
    });
  if (view === 'left')
    return Object.freeze({
      inline: negateVector(basis.longitudinal),
      cross: basis.vertical,
      depth: negateVector(basis.transverse),
    });
  if (view === 'right')
    return Object.freeze({
      inline: basis.longitudinal,
      cross: basis.vertical,
      depth: basis.transverse,
    });
  if (view === 'up')
    return Object.freeze({
      inline: negateVector(basis.longitudinal),
      cross: basis.transverse,
      depth: basis.vertical,
    });
  return Object.freeze({
    inline: negateVector(basis.longitudinal),
    cross: negateVector(basis.transverse),
    depth: negateVector(basis.vertical),
  });
};
