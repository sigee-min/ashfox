import type { Vec2 } from './identity';
import type { CubeFace, PlaneFaceDirection, PlaneNode } from './scene';

type Quad<T> = readonly [T, T, T, T];

/** Back winding exchanges left and right. Applying it twice restores front order. */
export const planeFaceOrder = <T>(corners: Quad<T>, side: PlaneFaceDirection): Quad<T> =>
  side === 'front' ? corners : [corners[1], corners[0], corners[3], corners[2]];

const rotateTextureCorners = (corners: Quad<Vec2>, rotation: 0 | 90 | 180 | 270): Quad<Vec2> => {
  const steps = rotation / 90;
  return [
    corners[steps % 4]!,
    corners[(1 + steps) % 4]!,
    corners[(2 + steps) % 4]!,
    corners[(3 + steps) % 4]!,
  ];
};

interface CanonicalPlaneUvTransform {
  readonly uv: [number, number];
  readonly uvSize: [number, number];
  readonly rotation: 0 | 90 | 180 | 270;
  readonly mirrorU: boolean;
  readonly mirrorV: boolean;
}

/** Shared rectangle-level lowering consumed by Bedrock and the glTF corner
 * projector.  No target may reinterpret a plane basis independently. */
export const canonicalPlaneTextureUvTransform = (
  plane: PlaneNode,
  face: CubeFace,
): CanonicalPlaneUvTransform | undefined => {
  if (!face.enabled || face.uv === undefined) return undefined;
  const width = face.uv[2] - face.uv[0];
  const height = face.uv[3] - face.uv[1];
  const orientation = plane.basis.orientation;
  const rotation = (((face.rotation ?? 0) + (orientation === 'rotate-90' ? 90 : 0)) % 360) as
    0 | 90 | 180 | 270;
  return Object.freeze({
    uv: [face.uv[0], face.uv[1]] as [number, number],
    uvSize: [width, height] as [number, number],
    rotation,
    mirrorU: orientation === 'mirror-u',
    mirrorV: orientation === 'mirror-v',
  });
};

/** One canonical pixel-corner chart for every plane exporter. */
export const canonicalPlaneTextureUvCorners = (
  plane: PlaneNode,
  face: CubeFace,
  direction: PlaneFaceDirection,
): Quad<Vec2> | undefined => {
  const transform = canonicalPlaneTextureUvTransform(plane, face);
  if (transform === undefined) return undefined;
  const [u, v] = transform.uv;
  const [width, height] = transform.uvSize;
  const [left, right] = transform.mirrorU ? [u + width, u] : [u, u + width];
  const [top, bottom] = transform.mirrorV ? [v + height, v] : [v, v + height];
  const base: Quad<Vec2> = [
    [left, bottom],
    [right, bottom],
    [right, top],
    [left, top],
  ];
  return rotateTextureCorners(planeFaceOrder(base, direction), transform.rotation);
};
