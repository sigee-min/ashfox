import type { WorldAmbienceBed } from '../../../../../../library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import type { BoulevardSection } from './boulevard/contract';

type PointXZ = BoulevardSection['from'];
type GradeSample = BoulevardSection['gradeProfile'][number];
type BedVolume = Pick<WorldAmbienceBed, 'min' | 'max' | 'clipPlanes'>;
type ClipPlane = BedVolume['clipPlanes'][number];

const BED_HEIGHT_M = 10;

const frontagePoint = ([[x0, z0], [x1, z1]]: readonly [PointXZ, PointXZ], t: number): PointXZ => [
  x0 + (x1 - x0) * t,
  z0 + (z1 - z0) * t,
];

const through = ([nx, ny, nz]: Vec3, [x, y, z]: Vec3): ClipPlane => [
  nx,
  ny,
  nz,
  nx * x + ny * y + nz * z,
];

const corridorVolume = (
  { axis: [ax, az], right: [rx, rz], frontage, length }: BoulevardSection,
  start: GradeSample,
  end: GradeSample,
): BedVolume => {
  const [left, right] = frontage.polylines;
  const [lx0, lz0] = frontagePoint(left, start.station / length);
  const [rx0, rz0] = frontagePoint(right, start.station / length);
  const [lx1, lz1] = frontagePoint(left, end.station / length);
  const [rx1, rz1] = frontagePoint(right, end.station / length);
  const slope = (end.y - start.y) / (end.station - start.station);
  const low = (value: number): number => Math.floor(value * 100) / 100;
  const high = (value: number): number => Math.ceil(value * 100) / 100;
  return {
    // These limits pass through the enclosure carver, which rounds to centimetres.
    min: [
      low(Math.min(lx0, rx0, lx1, rx1)),
      low(Math.min(start.y, end.y)),
      low(Math.min(lz0, rz0, lz1, rz1)),
    ],
    max: [
      high(Math.max(lx0, rx0, lx1, rx1)),
      high(Math.max(start.y, end.y) + BED_HEIGHT_M),
      high(Math.max(lz0, rz0, lz1, rz1)),
    ],
    clipPlanes: [
      through([-ax, 0, -az], [lx0, 0, lz0]),
      through([ax, 0, az], [lx1, 0, lz1]),
      through([-rx, 0, -rz], [lx0, 0, lz0]),
      through([rx, 0, rz], [rx0, 0, rz0]),
      through([ax * slope, -1, az * slope], [lx0, start.y, lz0]),
      through([-ax * slope, 1, -az * slope], [lx0, start.y + BED_HEIGHT_M, lz0]),
    ],
  };
};

/** Creates one oriented volume over each linear segment of the compiled grade. */
export const boulevardBedVolumes = (boulevard: BoulevardSection): readonly BedVolume[] =>
  boulevard.gradeProfile
    .slice(1)
    .map((end, i) => corridorVolume(boulevard, boulevard.gradeProfile[i]!, end));
