import { cross3 } from '../../math/vec3';
import type { PlaneNode } from '../../model';

interface MinecraftPlaneLowering {
  readonly origin: [number, number, number];
  readonly size: [number, number, number];
  readonly pivot?: [number, number, number];
  readonly rotation?: [number, number, number];
}

const negate = (value: number): number => (Math.abs(value) <= 0.000001 ? 0 : -value);

const vectorKey = (value: readonly number[]): string =>
  value.map((entry) => (Object.is(entry, -0) ? 0 : entry)).join(',');

/** Closed Bedrock lowering for every signed right-handed Minecraft plane
 * frame.  The table is deliberately exhaustive: geometry orientation must
 * never be inferred from a UV transform or from the first matching axis. */
const canonicalPlaneRotation = (plane: PlaneNode): [number, number, number] => {
  const { normal, uAxis, vAxis } = plane.basis;
  const validAxis = (axis: readonly number[]): boolean =>
    axis.length === 3 &&
    axis.filter((value) => value !== 0).length === 1 &&
    axis.every((value) => value === -1 || value === 0 || value === 1);
  if (
    !validAxis(normal) ||
    !validAxis(uAxis) ||
    !validAxis(vAxis) ||
    vectorKey(cross3(uAxis, vAxis)) !== vectorKey(normal)
  ) {
    throw new RangeError('Plane basis must be a signed right-handed axis frame.');
  }
  const key = `${vectorKey(normal)}|${vectorKey(uAxis)}|${vectorKey(vAxis)}`;
  const rotations: Readonly<Record<string, [number, number, number]>> = {
    '1,0,0|0,1,0|0,0,1': [90, 0, 90],
    '1,0,0|0,-1,0|0,0,-1': [90, 180, 90],
    '1,0,0|0,0,1|0,-1,0': [0, -90, 180],
    '1,0,0|0,0,-1|0,1,0': [0, 90, 0],
    '-1,0,0|0,1,0|0,0,-1': [90, 180, -90],
    '-1,0,0|0,-1,0|0,0,1': [90, 0, -90],
    '-1,0,0|0,0,1|0,1,0': [0, -90, 0],
    '-1,0,0|0,0,-1|0,-1,0': [0, 90, 180],
    '0,1,0|1,0,0|0,0,-1': [-90, 0, 180],
    '0,1,0|-1,0,0|0,0,1': [90, 0, 0],
    '0,1,0|0,0,1|1,0,0': [0, -90, 90],
    '0,1,0|0,0,-1|-1,0,0': [0, 90, -90],
    '0,-1,0|1,0,0|0,0,1': [90, 0, 180],
    '0,-1,0|-1,0,0|0,0,-1': [90, 180, 180],
    '0,-1,0|0,0,1|-1,0,0': [0, -90, -90],
    '0,-1,0|0,0,-1|1,0,0': [0, 90, 90],
    '0,0,1|1,0,0|0,1,0': [0, 180, 0],
    '0,0,1|-1,0,0|0,-1,0': [0, 180, 180],
    '0,0,1|0,1,0|-1,0,0': [0, 180, -90],
    '0,0,1|0,-1,0|1,0,0': [0, 180, 90],
    '0,0,-1|1,0,0|0,-1,0': [0, 0, 180],
    '0,0,-1|-1,0,0|0,1,0': [0, 0, 0],
    '0,0,-1|0,1,0|1,0,0': [0, 0, 90],
    '0,0,-1|0,-1,0|-1,0,0': [0, 0, -90],
  };
  const rotation = rotations[key];
  if (rotation === undefined)
    throw new RangeError(`Plane basis ${key} has no deterministic Bedrock lowering.`);
  return [...rotation];
};

const addScaled = (
  origin: readonly [number, number, number],
  axis: readonly [number, number, number],
  amount: number,
): [number, number, number] => [
  origin[0] + axis[0] * amount,
  origin[1] + axis[1] * amount,
  origin[2] + axis[2] * amount,
];

/** Lower a canonical chart to one Bedrock zero-depth element. */
export const lowerCanonicalPlane = (plane: PlaneNode): MinecraftPlaneLowering => {
  const { basis } = plane;
  const chartOrigin = addScaled(
    addScaled(
      addScaled(plane.transform.position, basis.uAxis, -plane.transform.pivot[0]),
      basis.vAxis,
      -plane.transform.pivot[1],
    ),
    basis.normal,
    -plane.transform.pivot[2],
  );
  const origin: [number, number, number] = [negate(chartOrigin[0]), chartOrigin[1], chartOrigin[2]];
  const rotation = canonicalPlaneRotation(plane);
  const hasRotation = rotation.some((value) => Math.abs(value) > 0.000001);
  return Object.freeze({
    origin,
    size: [plane.size[0], plane.size[1], 0] as [number, number, number],
    ...(hasRotation ? { pivot: origin, rotation } : {}),
  });
};
