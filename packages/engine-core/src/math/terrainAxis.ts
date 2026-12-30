type Point = { readonly x: number; readonly z: number };
type Row = readonly number[];

// Catmull-Rom through authored positions. Linear attributes cannot overshoot
// a positive radius or clearance between controls.
export function terrainAxis<T>(
  xs: Row,
  zs: Row,
  attributes: (mix: (row: Row) => number) => T,
  closed = false,
) {
  const axis: (Point & T)[] = [];
  const at = (row: Row, i: number) =>
    row[closed ? (i + row.length) % row.length : Math.min(row.length - 1, Math.max(0, i))]!;
  for (let i = 1; i < xs.length + Number(closed); i++) {
    for (let j = i === 1 ? 0 : 1; j <= 8; j++) {
      const t = j / 8;
      const cubic = (row: Row) => {
        const a = at(row, i - 2),
          b = row[i - 1]!,
          c = at(row, i),
          d = at(row, i + 1);
        return b + t * 0.5 * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
      };
      const x = cubic(xs),
        z = cubic(zs);
      const last = axis.at(-1);
      if (last?.x === x && last.z === z) continue;
      axis.push({
        x,
        z,
        ...attributes((row) => row[i - 1]! + (at(row, i) - row[i - 1]!) * t),
      });
    }
  }
  if (closed) axis.pop();
  return axis;
}

export function projectSegment(a: Point, b: Point, x: number, z: number) {
  const dx = b.x - a.x,
    dz = b.z - a.z;
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz)));
  return { t, distance: Math.sqrt((x - a.x - dx * t) ** 2 + (z - a.z - dz * t) ** 2) };
}
