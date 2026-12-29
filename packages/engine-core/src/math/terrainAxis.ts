type Point = { readonly x: number; readonly z: number };
type Row = readonly number[];

// Catmull-Rom through authored positions. Linear attributes cannot overshoot
// a positive radius or clearance between controls.
export function terrainAxis<T>(xs: Row, zs: Row, attributes: (mix: (row: Row) => number) => T) {
  const axis: (Point & T)[] = [];
  for (let i = 1; i < xs.length; i++) {
    for (let j = i === 1 ? 0 : 1; j <= 8; j++) {
      const t = j / 8;
      const cubic = (row: Row) => {
        const a = row[Math.max(0, i - 2)]!,
          b = row[i - 1]!,
          c = row[i]!,
          d = row[Math.min(xs.length - 1, i + 1)]!;
        return b + t * 0.5 * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
      };
      const x = cubic(xs),
        z = cubic(zs);
      const last = axis.at(-1);
      if (last?.x === x && last.z === z) continue;
      axis.push({
        x,
        z,
        ...attributes((row) => row[i - 1]! + (row[i]! - row[i - 1]!) * t),
      });
    }
  }
  return axis;
}

export function projectSegment(a: Point, b: Point, x: number, z: number) {
  const dx = b.x - a.x,
    dz = b.z - a.z;
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz)));
  return { t, distance: Math.hypot(x - a.x - dx * t, z - a.z - dz * t) };
}
