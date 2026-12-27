import * as THREE from 'three';
import type { UxViewport } from '../../../../spec/ux/contract';
import type { SpatialPoint } from '../../../../spec/spatial';

export interface WorldAnchor {
  /** Stable per generation. */
  readonly id: number;
  readonly point: SpatialPoint;
  readonly priority: number;
  /** Omit for a waypoint. The host maps id to localized text. */
  readonly name?: { readonly health?: number; readonly occlude: boolean };
}
export interface WorldMarker {
  id: number;
  /** Logical centre in the top-left sprite coordinate system. */
  x: number;
  y: number;
  blocks: number;
  /** Degrees clockwise from the centre of the compass, in [-180,180). */
  bearing: number;
  pointer?: 'left' | 'right' | 'up' | 'down';
  health?: number;
}
const wrapHeading = (degrees: number) => ((degrees % 360) + 360) % 360;
function worldCompass(yaw: number, x: number, y: number, width: number) {
  const heading = wrapHeading(yaw);
  const ticks = [];
  for (let i = Math.floor(heading / 30) - 3; i <= Math.floor(heading / 30) + 3; i++) {
    const at = Math.round(x + ((i * 30 - heading) * 32) / 30);
    if (Math.abs(at - x) <= Math.min(96, width / 2 - 8))
      ticks.push({ x: at, y, degrees: wrapHeading(i * 30) });
  }
  return { heading, ticks };
}

function worldEdge(
  behind: boolean,
  bearing: number,
  dx: number,
  dy: number,
  [cx, cy]: [number, number],
  [minX, minY, maxX, maxY]: [number, number, number, number],
) {
  const sx = behind ? (bearing < 0 ? -1 : 1) : dx,
    sy = behind ? 0 : dy;
  const tx = sx === 0 ? Infinity : ((sx < 0 ? minX : maxX) - cx) / sx;
  const ty = sy === 0 ? Infinity : ((sy < 0 ? minY : maxY) - cy) / sy;
  const t = Math.min(tx, ty);
  if (!Number.isFinite(t)) return;
  const x = THREE.MathUtils.clamp(cx + sx * t, minX, maxX);
  const y = THREE.MathUtils.clamp(cy + sy * t, minY, maxY);
  const pointer: WorldMarker['pointer'] =
    tx <= ty ? (sx < 0 ? 'left' : 'right') : sy < 0 ? 'up' : 'down';
  return { x, y, pointer };
}
function projectAnchor(
  a: WorldAnchor,
  delta: THREE.Vector3,
  local: THREE.Vector3,
  heading: number,
  blockMeters: number,
  near: number,
  focal: number,
  cx: number,
  cy: number,
  safe: readonly [number, number, number, number],
): WorldMarker | undefined {
  const [left, top, right, bottom] = safe;
  const w = a.name ? 64 : 24,
    h = a.name ? 20 : 12;
  const minX = left + w,
    maxX = right - w,
    minY = top + h,
    maxY = bottom - h;
  if (minX > maxX || minY > maxY || !Number.isFinite(delta.lengthSq())) return;
  const depth = -local.z;
  if (depth < near && (a.name || delta.lengthSq() < near * near)) return;
  const plane = Math.max(near, depth);
  const dx = local.x,
    dy = -local.y;
  let x = cx + (focal * dx) / plane,
    y = cy + (focal * dy) / plane;
  let pointer: WorldMarker['pointer'];
  const bearing =
    wrapHeading((Math.atan2(delta.x, -delta.z) * 180) / Math.PI - heading + 180) - 180;
  if (depth < near || x < minX || x > maxX || y < minY || y > maxY) {
    if (a.name) return;
    const edge = worldEdge(depth < 0, bearing, dx, dy, [cx, cy], [minX, minY, maxX, maxY]);
    if (!edge) return;
    ({ x, y, pointer } = edge);
  }
  return {
    id: a.id,
    x: Math.round(x),
    y: Math.round(y),
    blocks: Math.round(delta.length() / blockMeters),
    bearing,
    pointer,
    health: a.name?.health,
  };
}

/** One active perspective view. Feed the nearest 128 candidates from the
 * committed snapshot. Test sight through the host's public spatial query
 * only for labels that can win. Keep the result in logical sprite pixels. */
export class WorldHud {
  private last = new Set<number>();
  present(
    camera: THREE.PerspectiveCamera,
    v: UxViewport,
    blockMeters: number,
    anchors: readonly WorldAnchor[],
    visible: (a: WorldAnchor) => boolean,
  ) {
    const [l, t, r, b] = v.insets,
      s = v.scale,
      cx = v.width / (2 * s),
      cy = v.height / (2 * s);
    const left = Math.ceil(l / s),
      top = Math.ceil(t / s),
      right = Math.floor((v.width - r) / s),
      bottom = Math.floor((v.height - b) / s);
    const forward = camera.getWorldDirection(new THREE.Vector3());
    const eye = camera.getWorldPosition(new THREE.Vector3());
    const compass = worldCompass(
      (Math.atan2(forward.x, -forward.z) * 180) / Math.PI,
      Math.round((left + right) / 2),
      top + 6,
      right - left,
    );
    const focal = cy * camera.projectionMatrix.elements[5];
    const safe = [left, top + 32, right, bottom] as const;
    const sorted = anchors
      .slice(0, 128)
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          Number(this.last.has(b.id)) - Number(this.last.has(a.id)) ||
          a.id - b.id,
      );
    const markers: WorldMarker[] = [];
    let queries = 0;
    const delta = new THREE.Vector3(),
      local = new THREE.Vector3();
    for (const a of sorted) {
      local.fromArray(a.point);
      delta.copy(local).sub(eye);
      local.applyMatrix4(camera.matrixWorldInverse);
      const m = projectAnchor(
        a,
        delta,
        local,
        compass.heading,
        blockMeters,
        camera.near,
        focal,
        cx,
        cy,
        safe,
      );
      if (!m || markers.some((p) => Math.abs(p.x - m.x) < 128 && Math.abs(p.y - m.y) < 40))
        continue;
      if (a.name?.occlude) {
        if (queries >= 16) continue;
        queries++;
        if (!visible(a)) continue;
      }
      markers.push(m);
      if (markers.length === 16) break;
    }
    this.last = new Set(markers.map((m) => m.id));
    return { ...compass, markers, queries };
  }
}
