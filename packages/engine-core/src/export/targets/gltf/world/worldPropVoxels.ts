/**
 * Deterministic voxel-cluster proxies for world scatter and POI instances. Each asset
 * id maps to a species silhouette (broadleaf, conifer, palm, shrub, rock) built from
 * small voxels with per-voxel colour variation, so instanced forests read as foliage
 * rather than stacked boxes. Only exposed faces are emitted.
 */

interface PropGeometry {
  readonly positions: number[];
  readonly normals: number[];
  readonly colors: number[];
  readonly indices: number[];
}

type Rgb = readonly [number, number, number];

interface VoxelGrid {
  readonly size: number;
  readonly cells: Map<string, Rgb>;
}

const key = (x: number, y: number, z: number) => `${x},${y},${z}`;

const hashString = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

const createRng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const shade = (rgb: Rgb, k: number): Rgb => [
  Math.min(1, rgb[0] * k),
  Math.min(1, rgb[1] * k),
  Math.min(1, rgb[2] * k),
];

const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

const FACES = [
  {
    d: [0, 1, 0],
    c: [
      [0, 1, 0],
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
    ],
  },
  {
    d: [0, -1, 0],
    c: [
      [0, 0, 1],
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
    ],
  },
  {
    d: [0, 0, 1],
    c: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  {
    d: [0, 0, -1],
    c: [
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
  },
  {
    d: [1, 0, 0],
    c: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
  },
  {
    d: [-1, 0, 0],
    c: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
] as const;

// Baked directional occlusion so silhouettes keep form under flat ambient light.
const FACE_TONE = [1.0, 0.55, 0.86, 0.8, 0.9, 0.76] as const;

const meshGrid = (grid: VoxelGrid): PropGeometry => {
  const geom: PropGeometry = { positions: [], normals: [], colors: [], indices: [] };
  const sorted = [...grid.cells.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const [k, rgb] of sorted) {
    const [x, y, z] = k.split(',').map(Number) as [number, number, number];
    FACES.forEach((face, fi) => {
      const [dx, dy, dz] = face.d;
      if (grid.cells.has(key(x + dx, y + dy, z + dz))) return;
      if (dy === -1 && y === 0) return; // ground contact face is never visible
      const tone = FACE_TONE[fi]!;
      const base = geom.positions.length / 3;
      for (const c of face.c) {
        geom.positions.push(
          (x + c[0] - 0.5) * grid.size,
          (y + c[1]) * grid.size,
          (z + c[2] - 0.5) * grid.size,
        );
        geom.normals.push(dx, dy, dz);
        geom.colors.push(rgb[0] * tone, rgb[1] * tone, rgb[2] * tone, 1);
      }
      geom.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    });
  }
  return geom;
};

interface Blob {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

// One ellipsoid blob, rough-edged by `rng` (called once per candidate cell, in scan order).
const fillBlob = (
  grid: VoxelGrid,
  b: Blob,
  rng: () => number,
  paint: (x: number, y: number, z: number, depth: number) => Rgb,
  roughness: number,
): void => {
  for (let y = Math.max(0, Math.floor(b.cy - b.ry)); y <= Math.ceil(b.cy + b.ry); y += 1) {
    for (let x = Math.floor(b.cx - b.rx); x <= Math.ceil(b.cx + b.rx); x += 1) {
      for (let z = Math.floor(b.cz - b.rz); z <= Math.ceil(b.cz + b.rz); z += 1) {
        const d = Math.hypot((x - b.cx) / b.rx, (y - b.cy) / b.ry, (z - b.cz) / b.rz);
        if (d <= 1 - rng() * roughness) grid.cells.set(key(x, y, z), paint(x, y, z, d));
      }
    }
  }
};

const fillBlobs = (
  grid: VoxelGrid,
  blobs: readonly Blob[],
  rng: () => number,
  paint: (x: number, y: number, z: number, depth: number) => Rgb,
  roughness = 0.22,
): void => {
  for (const b of blobs) fillBlob(grid, b, rng, paint, roughness);
};

const foliagePaint =
  (rng: () => number, base: Rgb, tip: Rgb, top: number, bottom: number) =>
  (_x: number, y: number, _z: number, depth: number): Rgb => {
    const h = Math.min(1, Math.max(0, (y - bottom) / Math.max(1, top - bottom)));
    let rgb = mixRgb(shade(base, 0.72), tip, h * 0.75);
    rgb = shade(rgb, 0.86 + rng() * 0.26 - depth * 0.08);
    if (rng() < 0.07) rgb = mixRgb(rgb, tip, 0.6);
    return rgb;
  };

const addTrunk = (grid: VoxelGrid, height: number, bark: Rgb, rng: () => number, w = 1) => {
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < w; x += 1) {
      for (let z = 0; z < w; z += 1) {
        grid.cells.set(key(x, y, z), shade(bark, 0.88 + rng() * 0.22));
      }
    }
  }
};

const BARK: Rgb = [0.34, 0.23, 0.15];

/**
 * Tree voxel edge in metres. Settlement structures are built at one block per metre,
 * so trees use a coarser grid than rocks and shrubs to reach believable heights
 * (pines ~13m, oaks ~10m) beside two-storey houses.
 */
const TREE_VOXEL = 0.8;

const buildBroadleaf = (rng: () => number, leaf: Rgb, tip: Rgb): VoxelGrid => {
  const grid: VoxelGrid = { size: TREE_VOXEL, cells: new Map() };
  addTrunk(grid, 7, BARK, rng);
  grid.cells.set(key(1, 5, 0), BARK);
  grid.cells.set(key(-1, 6, 0), BARK);
  const blobs: Blob[] = [{ cx: 0, cy: 9.2, cz: 0, rx: 4.4, ry: 3.4, rz: 4.4 }];
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2 + rng() * 0.9;
    blobs.push({
      cx: Math.cos(a) * 2.6,
      cy: 8 + rng() * 2.4,
      cz: Math.sin(a) * 2.6,
      rx: 2.2 + rng(),
      ry: 1.9 + rng() * 0.8,
      rz: 2.2 + rng(),
    });
  }
  fillBlobs(grid, blobs, rng, foliagePaint(rng, leaf, tip, 12.5, 5.5));
  return grid;
};

const buildConifer = (rng: () => number, leaf: Rgb, tip: Rgb): VoxelGrid => {
  const grid: VoxelGrid = { size: TREE_VOXEL, cells: new Map() };
  addTrunk(grid, 13, BARK, rng);
  const paint = foliagePaint(rng, leaf, tip, 15, 3);
  const tiers = 5;
  for (let t = 0; t < tiers; t += 1) {
    const y0 = 3 + t * 2.3;
    const radius = 4.2 - t * 0.78;
    fillBlobs(
      grid,
      [{ cx: 0, cy: y0 + 0.6, cz: 0, rx: radius, ry: 1.25, rz: radius }],
      rng,
      paint,
      0.3,
    );
  }
  for (let y = 14; y < 16; y += 1) grid.cells.set(key(0, y, 0), paint(0, y, 0, 0));
  return grid;
};

const buildPalm = (rng: () => number, leaf: Rgb, tip: Rgb): VoxelGrid => {
  const grid: VoxelGrid = { size: TREE_VOXEL, cells: new Map() };
  const bark: Rgb = [0.5, 0.38, 0.24];
  let lean = 0;
  for (let y = 0; y < 13; y += 1) {
    if (y > 4 && y % 3 === 0) lean += 1;
    grid.cells.set(key(lean, y, 0), shade(bark, y % 2 ? 0.86 : 1.02));
  }
  const paint = foliagePaint(rng, leaf, tip, 14, 9);
  const fronds = 6;
  for (let f = 0; f < fronds; f += 1) {
    const a = (f / fronds) * Math.PI * 2 + rng() * 0.4;
    for (let s = 1; s <= 6; s += 1) {
      const x = Math.round(lean + Math.cos(a) * s);
      const z = Math.round(Math.sin(a) * s);
      const y = 13 - Math.floor((s * s) / 9);
      grid.cells.set(key(x, y, z), paint(x, y, z, 0));
    }
  }
  return grid;
};

const buildShrub = (rng: () => number, leaf: Rgb, tip: Rgb, berries: boolean): VoxelGrid => {
  const grid: VoxelGrid = { size: 0.36, cells: new Map() };
  const blobs: Blob[] = [
    { cx: 0, cy: 1.6, cz: 0, rx: 2.8, ry: 1.9, rz: 2.6 },
    { cx: 1.4, cy: 1.2, cz: -0.8, rx: 1.8, ry: 1.4, rz: 1.8 },
  ];
  const paint = foliagePaint(rng, leaf, tip, 3.5, 0);
  fillBlobs(grid, blobs, rng, (x, y, z, d) =>
    berries && rng() < 0.08 ? [0.62, 0.12, 0.2] : paint(x, y, z, d),
  );
  return grid;
};

const ROCK_MOSS: Rgb = [0.32, 0.42, 0.22];
const MARKER_WOOD: Rgb = [0.42, 0.3, 0.19];

const buildRock = (rng: () => number, stone: Rgb): VoxelGrid => {
  const grid: VoxelGrid = { size: 0.4, cells: new Map() };
  const blobs: Blob[] = [
    { cx: 0, cy: 1.2, cz: 0, rx: 2.4, ry: 1.9, rz: 2.1 },
    { cx: 1.2, cy: 2.4, cz: -0.4, rx: 1.4, ry: 1.2, rz: 1.3 },
    { cx: -1.4, cy: 0.6, cz: 1, rx: 1.3, ry: 0.9, rz: 1.2 },
  ];
  fillBlobs(
    grid,
    blobs,
    rng,
    (_x, y) => {
      const moss = y >= 3 && rng() < 0.25;
      return moss ? ROCK_MOSS : shade(stone, 0.82 + rng() * 0.3);
    },
    0.28,
  );
  return grid;
};

// Non-vegetation POIs (props, signs, lights) get a neutral timber marker; engines are
// expected to swap the proxy for the referenced model asset.
const buildMarker = (rng: () => number): VoxelGrid => {
  const grid: VoxelGrid = { size: 0.3, cells: new Map() };
  const wood = MARKER_WOOD;
  for (let y = 0; y < 6; y += 1) grid.cells.set(key(0, y, 0), shade(wood, 0.9 + rng() * 0.2));
  for (let x = -1; x <= 1; x += 1) {
    for (let z = -1; z <= 1; z += 1) grid.cells.set(key(x, 6, z), shade(wood, 0.8 + rng() * 0.2));
  }
  return grid;
};

export type PropSpecies = 'rock' | 'conifer' | 'palm' | 'shrub' | 'broadleaf' | 'marker';

/** Proxy class of a scatter/POI asset: the one table the glTF proxies and the world QA read. */
export interface PropClass {
  readonly species: PropSpecies;
  /** Base and highlight colours (linear 0..1); a rock's highlight is its moss. */
  readonly colors: readonly [Rgb, Rgb];
  readonly berries: boolean;
}

const PROP_CLASS_RULES: readonly (readonly [RegExp, (lower: string) => PropClass])[] = [
  [
    /rock|boulder|stone|outcrop/,
    (lower) => ({
      species: 'rock',
      colors: [
        /sand|desert|canyon/.test(lower) ? [0.66, 0.52, 0.36] : [0.5, 0.49, 0.47],
        ROCK_MOSS,
      ],
      berries: false,
    }),
  ],
  [
    /pine|spruce|fir|conifer/,
    () => ({
      species: 'conifer',
      colors: [
        [0.13, 0.31, 0.2],
        [0.27, 0.48, 0.3],
      ],
      berries: false,
    }),
  ],
  [
    /palm/,
    () => ({
      species: 'palm',
      colors: [
        [0.22, 0.5, 0.2],
        [0.48, 0.7, 0.28],
      ],
      berries: false,
    }),
  ],
  [
    /bush|shrub|thicket|berry|hedge/,
    (lower) => ({
      species: 'shrub',
      colors: [
        [0.2, 0.42, 0.18],
        [0.42, 0.62, 0.26],
      ],
      berries: /berry/.test(lower),
    }),
  ],
  [
    /birch|aspen/,
    () => ({
      species: 'broadleaf',
      colors: [
        [0.38, 0.55, 0.2],
        [0.7, 0.78, 0.32],
      ],
      berries: false,
    }),
  ],
  [
    /tree|oak|maple|elm|willow|grove/,
    () => ({
      species: 'broadleaf',
      colors: [
        [0.2, 0.44, 0.17],
        [0.5, 0.68, 0.24],
      ],
      berries: false,
    }),
  ],
];

/** Classifies an asset id; unmatched (non-vegetation) assets get the neutral timber marker. */
export const classifyPropAsset = (asset: string): PropClass => {
  const lower = asset.toLowerCase();
  for (const [re, build] of PROP_CLASS_RULES) if (re.test(lower)) return build(lower);
  return { species: 'marker', colors: [MARKER_WOOD, MARKER_WOOD], berries: false };
};

const speciesGrid = (asset: string, rng: () => number): VoxelGrid => {
  const cls = classifyPropAsset(asset);
  const [base, tip] = cls.colors;
  switch (cls.species) {
    case 'rock':
      return buildRock(rng, base);
    case 'conifer':
      return buildConifer(rng, base, tip);
    case 'palm':
      return buildPalm(rng, base, tip);
    case 'shrub':
      return buildShrub(rng, base, tip, cls.berries);
    case 'broadleaf':
      return buildBroadleaf(rng, base, tip);
    case 'marker':
      return buildMarker(rng);
  }
};

const geometryCache = new Map<string, PropGeometry>();

/** Builds (and memoises) the instanced proxy geometry for a scatter or POI asset id. */
export const buildProceduralPropGeometry = (asset: string): PropGeometry => {
  const cached = geometryCache.get(asset);
  if (cached) return cached;
  const geom = meshGrid(speciesGrid(asset, createRng(hashString(asset))));
  geometryCache.set(asset, geom);
  return geom;
};
