import type { Vec3 } from './identity';
import type { PlaneNode } from './scene';

/** Pivot-relative corner, optionally offset along the plane normal for thickness. */
export const planeCorner = (node: PlaneNode, right: 0 | 1, top: 0 | 1, n = 0): Vec3 => {
  const { uAxis: ux, vAxis: vx, normal: nx } = node.basis;
  const u = right * node.size[0],
    v = top * node.size[1];
  const p = node.transform.pivot;
  return [
    ux[0] * (u - p[0]) + vx[0] * (v - p[1]) - nx[0] * (p[2] - n),
    ux[1] * (u - p[0]) + vx[1] * (v - p[1]) - nx[1] * (p[2] - n),
    ux[2] * (u - p[0]) + vx[2] * (v - p[1]) - nx[2] * (p[2] - n),
  ];
};
