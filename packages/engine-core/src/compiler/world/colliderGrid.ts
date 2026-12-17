import { type WorldXzBounds } from './spatialBins';

interface SampleAxis {
  readonly origin: number;
  readonly step: number;
  readonly count: number;
}

// Collider columns occupy whole metre cells between the two floored edges.
export const colliderAxis = (start: number, span: number): SampleAxis => {
  const origin = Math.floor(start);
  return { origin, step: 1, count: Math.floor(start + span) - origin };
};

// Charge each clipped cell centre once per cut per output grid, even at identical resolutions.
export const coverageGrid = ({ origin, step, count }: SampleAxis, pad: number) => {
  const axis = (lo: number, hi: number) => {
    const first = Math.max(0, Math.ceil((lo - pad - origin) / step - 0.5));
    const last = Math.min(count - 1, Math.floor((hi + pad - origin) / step - 0.5));
    return Math.max(0, last - first + 1);
  };
  return (b: WorldXzBounds) => axis(b.minX, b.maxX) * axis(b.minZ, b.maxZ);
};

export const colliderCoverage = (size: number) => coverageGrid(colliderAxis(-size / 2, size), 0);
