import { fnv1a32 } from '@ashfox/internal-contracts';

type PcgUnit =
  'm' | 'm/s' | 'm3/s' | 'm2' | 'norm01' | 'unitVec3' | 'rad' | 'index' | 'weight' | 'bool';

type PcgLayerId = 'macro' | 'macro_summary' | 'erosion' | 'water' | 'climate';

export interface PcgNodeSpec<TId extends string = PcgLayerId> {
  readonly id: TId;
  readonly unit: PcgUnit;
  readonly inputs: readonly TId[];
  readonly supportRadius: number;
  readonly digest: string;
}

export interface PcgGraph {
  readonly nodes: ReadonlyMap<string, PcgNodeSpec<string>>;
  readonly order: readonly string[];
  readonly cumulativeSupport: ReadonlyMap<string, number>;
  readonly maxSupport: number;
  readonly digest: string;
}

export interface PcgFieldTileCoord {
  readonly tx: number;
  readonly tz: number;
}

export interface PcgTileConfig {
  readonly seed: number;
  readonly cellSize: number;
  readonly tileCells: number;
  readonly halo: number;
  readonly seaLevel: number;
}

interface PcgBufferLayout {
  readonly tx: number;
  readonly tz: number;
  readonly halo: number;
  readonly originX: number;
  readonly originZ: number;
  readonly tileVerts: number;
  readonly padSize: number;
  readonly padCount: number;
  readonly coreCount: number;
}

export interface PcgSourceSpan {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export class PcgConstraintError extends Error {
  readonly code: string;
  readonly source: PcgSourceSpan;
  readonly subjectId: string;

  constructor(code: string, subjectId: string, source: PcgSourceSpan, detail: string) {
    super(`${source.file}:${source.line}:${source.column} [${code}] ${subjectId}: ${detail}`);
    this.name = 'PcgConstraintError';
    this.code = code;
    this.source = source;
    this.subjectId = subjectId;
  }
}

export interface TileAddress extends PcgFieldTileCoord {
  readonly tileSize: number;
}

export interface Bounds2 {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

/** Half-open floor-negative cell owner for world `(wx, wz)`. */
export const ownerCell = (wx: number, wz: number, tileSize: number): readonly [number, number] => [
  Math.floor(wx / tileSize) || 0,
  Math.floor(wz / tileSize) || 0,
];

/** True when `(wx, wz)` lies inside the half-open tile `[min, max)`. */
export const tileContains = (tile: TileAddress, wx: number, wz: number): boolean => {
  const [cx, cz] = ownerCell(wx, wz, tile.tileSize);
  return cx === tile.tx && cz === tile.tz;
};

export const D8_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
export const D8_DZ = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
export const D8_DIST = new Float64Array([
  Math.SQRT2,
  1,
  Math.SQRT2,
  1,
  1,
  Math.SQRT2,
  1,
  Math.SQRT2,
]);

const hexDigest = (value: number): string => (value >>> 0).toString(16).padStart(8, '0');

export const createBufferLayout = (
  coord: PcgFieldTileCoord,
  cfg: PcgTileConfig,
  halo = cfg.halo,
): PcgBufferLayout => {
  const tileVerts = cfg.tileCells + 1;
  const padSize = tileVerts + halo * 2;
  return {
    tx: coord.tx,
    tz: coord.tz,
    halo,
    originX: coord.tx * cfg.tileCells - halo,
    originZ: coord.tz * cfg.tileCells - halo,
    tileVerts,
    padSize,
    padCount: padSize * padSize,
    coreCount: tileVerts * tileVerts,
  };
};

const validateNodeSpecs = (
  nodes: readonly PcgNodeSpec<string>[],
): ReadonlyMap<string, PcgNodeSpec<string>> => {
  const map = new Map<string, PcgNodeSpec<string>>();
  for (const node of nodes) {
    if (map.has(node.id)) throw new Error(`PCG graph duplicate node: ${node.id}`);
    if (!Number.isInteger(node.supportRadius) || node.supportRadius < 0) {
      throw new Error(`PCG graph invalid support radius for ${node.id}: ${node.supportRadius}`);
    }
    map.set(node.id, node);
  }
  for (const node of nodes) {
    for (const input of node.inputs) {
      if (!map.has(input)) {
        throw new Error(`PCG graph unknown input ${input} for node ${node.id}`);
      }
    }
  }
  return map;
};

const topoSortNodes = (nodes: ReadonlyMap<string, PcgNodeSpec<string>>): readonly string[] => {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [id, node] of nodes) {
    inDegree.set(id, node.inputs.length);
    for (const input of node.inputs) {
      const list = dependents.get(input) ?? [];
      list.push(id);
      dependents.set(input, list);
    }
  }
  const queue = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([id]) => id)
    .sort();
  const order: string[] = [];
  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head]!;
    order.push(id);
    const next = (dependents.get(id) ?? []).sort();
    for (const dep of next) {
      const rem = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, rem);
      if (rem === 0) queue.push(dep);
    }
  }
  if (order.length !== nodes.size) {
    throw new Error('PCG graph cycle detected');
  }
  return order;
};

const buildPcgGraph = (nodes: readonly PcgNodeSpec<string>[], maxSupport: number): PcgGraph => {
  const map = validateNodeSpecs(nodes);
  const order = topoSortNodes(map);
  const cumulativeSupport = new Map<string, number>();
  const digestParts: string[] = [];
  for (const id of order) {
    const node = map.get(id)!;
    const maxInput = node.inputs.reduce(
      (best, inp) => Math.max(best, cumulativeSupport.get(inp) ?? 0),
      0,
    );
    const total = maxInput + node.supportRadius;
    if (total > maxSupport) {
      throw new Error(`PCG support radius exceeded at ${id}: ${total} > max ${maxSupport}`);
    }
    cumulativeSupport.set(id, total);
    digestParts.push(
      `${id}:${node.unit}:${node.inputs.join(',')}:${node.supportRadius}:${node.digest}`,
    );
  }
  return {
    nodes: map,
    order,
    cumulativeSupport,
    maxSupport,
    digest: hexDigest(fnv1a32(digestParts.join('|'))),
  };
};

const nodeDigest = (seed: number, cellSize: number, id: PcgLayerId, radius: number): string =>
  hexDigest(fnv1a32(`${seed}|${cellSize}|${id}|${radius}`));

export const createPcgDag = (seed: number, cellSize: number, macroSupport = 0): PcgGraph => {
  const nodes: readonly PcgNodeSpec[] = [
    {
      id: 'macro',
      unit: 'm',
      inputs: [],
      supportRadius: macroSupport,
      digest: nodeDigest(seed, cellSize, 'macro', macroSupport),
    },
    {
      id: 'macro_summary',
      unit: 'm3/s',
      inputs: [],
      supportRadius: 0,
      digest: nodeDigest(seed, cellSize, 'macro_summary', 0),
    },
    {
      id: 'erosion',
      unit: 'm',
      inputs: ['macro', 'macro_summary'],
      supportRadius: 1,
      digest: nodeDigest(seed, cellSize, 'erosion', 1),
    },
    {
      id: 'water',
      unit: 'm',
      inputs: ['erosion', 'macro_summary'],
      supportRadius: 0,
      digest: nodeDigest(seed, cellSize, 'water', 0),
    },
    {
      id: 'climate',
      unit: 'weight',
      inputs: ['macro', 'erosion', 'water', 'macro_summary'],
      supportRadius: 0,
      digest: nodeDigest(seed, cellSize, 'climate', 0),
    },
  ];
  return buildPcgGraph(nodes, macroSupport + 1);
};
