import assert from 'node:assert/strict';
import type { Vec3 } from '../../src/model/identity';
import type { AuditObb } from '../../src/audit/model/primObb';
import { analyzeSilhouettes } from '../../src/audit/model/silhouette';

const GRID = 48;

const rotateY = (v: Vec3, rad: number): Vec3 => {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
};

const rotateZ = (v: Vec3, rad: number): Vec3 => {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
};

const makeObb = (nodeId: string, center: Vec3, half: Vec3, rotZDeg = 0, rotYDeg = 0): AuditObb => {
  const rz = (rotZDeg * Math.PI) / 180;
  const ry = (rotYDeg * Math.PI) / 180;
  const rot = (v: Vec3): Vec3 => rotateY(rotateZ(v, rz), ry);
  const ax = rot([1, 0, 0]);
  const ay = rot([0, 1, 0]);
  const az = rot([0, 0, 1]);
  const rx = Math.abs(ax[0]) * half[0] + Math.abs(ay[0]) * half[1] + Math.abs(az[0]) * half[2];
  const ryExt = Math.abs(ax[1]) * half[0] + Math.abs(ay[1]) * half[1] + Math.abs(az[1]) * half[2];
  const rzExt = Math.abs(ax[2]) * half[0] + Math.abs(ay[2]) * half[1] + Math.abs(az[2]) * half[2];
  return {
    nodeId,
    parentId: null,
    center,
    half,
    ax,
    ay,
    az,
    corners: [],
    aabbMin: [center[0] - rx, center[1] - ryExt, center[2] - rzExt],
    aabbMax: [center[0] + rx, center[1] + ryExt, center[2] + rzExt],
    volume: half[0] * half[1] * half[2] * 8,
    angled: rotZDeg !== 0 || rotYDeg !== 0,
    isPlane: half[2] === 0,
    solidPlane: false,
    opaque: true,
  };
};

const worldBounds = (obbs: readonly AuditObb[]): readonly [Vec3, Vec3] => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const obb of obbs) {
    for (let k = 0; k < 3; k += 1) {
      min[k] = Math.min(min[k]!, obb.aabbMin[k]!);
      max[k] = Math.max(max[k]!, obb.aabbMax[k]!);
    }
  }
  return [min, max];
};

const pointInQuadHalfOpen = (
  px: number,
  py: number,
  xs: readonly [number, number, number, number],
  ys: readonly [number, number, number, number],
): boolean => {
  // Cast a ray to the right from this individual sample. The crossing parity
  // is independent of scanline span construction and integer range rounding.
  let inside = false;
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) & 3;
    const yi = ys[i]!;
    const yj = ys[j]!;
    if (yi > py !== yj > py) {
      const crossing = xs[i]! + ((py - yi) * (xs[j]! - xs[i]!)) / (yj - yi);
      if (px < crossing) inside = !inside;
    }
  }
  return inside;
};

const referenceStampFace = (
  grid: Uint8Array,
  cx: number,
  cy: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): void => {
  if (Math.abs(ax * by - ay * bx) <= 1e-9) return;
  const xs: readonly [number, number, number, number] = [
    cx - ax - bx,
    cx + ax - bx,
    cx + ax + bx,
    cx - ax + bx,
  ];
  const ys: readonly [number, number, number, number] = [
    cy - ay - by,
    cy + ay - by,
    cy + ay + by,
    cy - ay + by,
  ];
  for (let y = 0; y < GRID; y += 1) {
    for (let x = 0; x < GRID; x += 1) {
      if (pointInQuadHalfOpen(x + 0.5, y + 0.5, xs, ys)) grid[y * GRID + x] = 1;
    }
  }
};

const referenceViewGrid = (
  obbs: readonly AuditObb[],
  axisU: 0 | 1 | 2,
  axisV: 0 | 1 | 2,
  wMin: Vec3,
  wMax: Vec3,
): Uint8Array => {
  const spanU = Math.max(0.01, wMax[axisU]! - wMin[axisU]!);
  const spanV = Math.max(0.01, wMax[axisV]! - wMin[axisV]!);
  const centerU = (wMin[axisU]! + wMax[axisU]!) * 0.5;
  const centerV = (wMin[axisV]! + wMax[axisV]!) * 0.5;
  const scale = (GRID - 4) / Math.max(spanU, spanV);
  const origin = GRID * 0.5;
  const grid = new Uint8Array(GRID * GRID);
  for (const obb of obbs) {
    const cu = obb.center[axisU]!;
    const cv = obb.center[axisV]!;
    const exU = obb.ax[axisU]! * obb.half[0] * scale;
    const exV = obb.ax[axisV]! * obb.half[0] * scale;
    const eyU = obb.ay[axisU]! * obb.half[1] * scale;
    const eyV = obb.ay[axisV]! * obb.half[1] * scale;
    const ezU = obb.az[axisU]! * obb.half[2] * scale;
    const ezV = obb.az[axisV]! * obb.half[2] * scale;
    const ox = origin + (cu - centerU) * scale;
    const oy = origin + (cv - centerV) * scale;
    for (const s of [-1, 1]) {
      referenceStampFace(grid, ox + exU * s, oy + exV * s, eyU, eyV, ezU, ezV);
      referenceStampFace(grid, ox + eyU * s, oy + eyV * s, exU, exV, ezU, ezV);
      referenceStampFace(grid, ox + ezU * s, oy + ezV * s, exU, exV, eyU, eyV);
    }
  }
  return grid;
};

const referenceGridStats = (grid: Uint8Array) => {
  let area = 0;
  let perimeter = 0;
  let minX = GRID;
  let maxX = -1;
  let minY = GRID;
  let maxY = -1;
  for (let y = 0; y < GRID; y += 1) {
    for (let x = 0; x < GRID; x += 1) {
      if (grid[y * GRID + x] === 0) continue;
      area += 1;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      if (x === 0 || grid[y * GRID + x - 1] === 0) perimeter += 1;
      if (x === GRID - 1 || grid[y * GRID + x + 1] === 0) perimeter += 1;
      if (y === 0 || grid[(y - 1) * GRID + x] === 0) perimeter += 1;
      if (y === GRID - 1 || grid[(y + 1) * GRID + x] === 0) perimeter += 1;
    }
  }
  if (area === 0) return { fill: 1, compactness: 1 };
  const bboxArea = Math.max(1, (maxX - minX + 1) * (maxY - minY + 1));
  return { fill: area / bboxArea, compactness: perimeter / (4 * Math.sqrt(area)) };
};

const assertMatchesReference = (label: string, obbs: readonly AuditObb[]): void => {
  const [wMin, wMax] = worldBounds(obbs);
  const actual = analyzeSilhouettes(obbs, wMin, wMax);
  const views = [
    referenceViewGrid(obbs, 0, 1, wMin, wMax),
    referenceViewGrid(obbs, 2, 1, wMin, wMax),
    referenceViewGrid(obbs, 0, 2, wMin, wMax),
  ];
  for (const [i, expected] of views.entries()) {
    const occupied = actual.views[i]!;
    for (let cell = 0; cell < expected.length; cell += 1) {
      assert.equal(occupied[cell], expected[cell], `${label}: view ${i}, cell ${cell}`);
    }
  }
  const stats = views.map(referenceGridStats);
  const expFill = stats.reduce((s, v) => s + v.fill, 0) / 3;
  const expComp = stats.reduce((s, v) => s + v.compactness, 0) / 3;
  assert.ok(
    Math.abs(actual.avgFillRatio - expFill) < 1e-12,
    `${label}: fill ${actual.avgFillRatio} !== reference ${expFill}`,
  );
  assert.ok(
    Math.abs(actual.avgCompactness - expComp) < 1e-12,
    `${label}: compactness ${actual.avgCompactness} !== reference ${expComp}`,
  );
};

// 1. Frontal axis-aligned cube: solid 44x44 occupancy without interior holes, compactness === 1.0
const unitCube = [makeObb('cube', [0, 10, 0], [10, 10, 10])];
const [cubeMin, cubeMax] = worldBounds(unitCube);
const cubeSil = analyzeSilhouettes(unitCube, cubeMin, cubeMax);
assert.equal(cubeSil.avgFillRatio, 1, 'axis-aligned cube must have solid fill without holes');
assert.ok(
  Math.abs(cubeSil.avgCompactness - 1) < 1e-9,
  `square cube compactness must be 1.0, got ${cubeSil.avgCompactness}`,
);
assert.equal(cubeSil.frontSymmetryIoU, 1);
assert.equal(cubeSil.baseStability, true);
assertMatchesReference('unitCube', unitCube);

// 2. Non-square axis-aligned prism + large world coordinates stay bounded on 48x48 grid
const tallPrism = [makeObb('prism', [0, 5000, 0], [4000, 5000, 2000])];
assertMatchesReference('tallPrism', tallPrism);
const [prismMin, prismMax] = worldBounds(tallPrism);
assert.equal(analyzeSilhouettes(tallPrism, prismMin, prismMax).avgFillRatio, 1);

// 3. Deterministic edge tie-breaking: projected edges landing exactly on half-integer cell centers
// World span 44 -> scale = 1.0. Cells centered at 2.5 are included, 45.5 excluded.
const halfIntBox = [makeObb('half_int', [0, 0, 0], [21.5, 21.5, 21.5])];
const halfIntSil = analyzeSilhouettes(halfIntBox, [-22, -22, -22], [22, 22, 22]);
assert.equal(halfIntSil.avgFillRatio, 1);
assert.ok(Math.abs(halfIntSil.avgCompactness - 1) < 1e-9);
assert.equal(halfIntSil.frontSymmetryIoU, 1);
for (const view of halfIntSil.views) {
  for (let y = 0; y < GRID; y += 1) {
    for (let x = 0; x < GRID; x += 1) {
      const expected = x >= 2 && x < 45 && y >= 2 && y < 45 ? 1 : 0;
      assert.equal(view[y * GRID + x], expected, `half-open boundary cell (${x},${y})`);
    }
  }
}

// 4. Rotated single boxes (45 deg diamond and 3D multi-axis rotation) match reference occupancy
const rotated45 = [makeObb('rot45', [0, 8, 0], [8, 8, 8], 45, 0)];
assertMatchesReference('rotated45', rotated45);
const rotated3d = [makeObb('rot3d', [0, 10, 0], [6, 12, 4], 22.5, 35)];
assertMatchesReference('rotated3d', rotated3d);

// 5. Multi-part symmetric & angled fixture matches reference occupancy and breaks up boxiness
// audit/calibration.test.ts and audit/profiles.test.ts cover the profile policy.
const multiPart = [
  makeObb('torso', [0, 10, 0], [4, 6, 3]),
  makeObb('head', [0, 19, 0], [3, 3, 3]),
  makeObb('arm_l', [-7, 12, 0], [2, 5, 2], 22.5, 0),
  makeObb('arm_r', [7, 12, 0], [2, 5, 2], -22.5, 0),
  makeObb('base', [0, 2, 0], [5, 2, 4]),
];
assertMatchesReference('multiPart', multiPart);
const [mpMin, mpMax] = worldBounds(multiPart);
const mpSil = analyzeSilhouettes(multiPart, mpMin, mpMax);
assert.ok(mpSil.avgFillRatio < cubeSil.avgFillRatio, 'multi-part silhouette breaks up boxiness');
assert.ok(mpSil.avgCompactness > cubeSil.avgCompactness, 'multi-part perimeter/area exceeds cube');
assert.equal(mpSil.frontSymmetryIoU, 1, 'symmetric multi-part fixture retains exact symmetry');

// 6. Degenerate boundaries: empty scene and zero-thickness plane
const { views: emptyViews, ...emptySummary } = analyzeSilhouettes([], [0, 0, 0], [0, 0, 0]);
assert.deepEqual(emptySummary, {
  avgFillRatio: 1,
  avgCompactness: 1,
  frontSymmetryIoU: 0,
  baseStability: false,
});
for (const view of emptyViews) {
  assert.equal(view.length, GRID * GRID);
  assert.ok(view.every((cell) => cell === 0));
}
const flatPlane = [makeObb('plane', [0, 5, 0], [8, 5, 0])];
assertMatchesReference('flatPlane', flatPlane);

console.log('silhouette polygon fill tests ok');
