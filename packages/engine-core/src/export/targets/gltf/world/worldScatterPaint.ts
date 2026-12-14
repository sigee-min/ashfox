import { linearVertexColors } from '../../../../textures/vertexColor';
import type { PropGeometry } from './worldModelProp';

export interface InstancedPropParts<Key = string> {
  readonly solid: PropGeometry;
  readonly paintByModel: ReadonlyMap<Key, PropGeometry>;
}

const sameStream = (
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  start = 0,
  length = a.length,
): boolean => {
  if (a.length !== b.length) return false;
  for (let i = start; i < start + length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const sameTopology = (a: PropGeometry, b: PropGeometry): boolean =>
  a.colors.stride === b.colors.stride &&
  sameStream(a.indices, b.indices) &&
  sameStream(a.positions, b.positions) &&
  sameStream(a.normals, b.normals);

const sameFace = (a: PropGeometry, b: PropGeometry, vertex: number): boolean => {
  if (!a.faces || !b.faces) return a.faces === b.faces;
  return (
    sameStream(a.faces.edge, b.faces.edge, vertex * 2, 2) &&
    sameStream(a.faces.st, b.faces.st, vertex * 2, 2)
  );
};

const sameAppearance = (a: PropGeometry, b: PropGeometry, vertex: number): boolean =>
  sameFace(a, b, vertex) &&
  a.roles[vertex] === b.roles[vertex] &&
  sameStream(a.uvs, b.uvs, vertex * 2, 2) &&
  sameStream(a.colors.values, b.colors.values, vertex * a.colors.stride, a.colors.stride);

const extractFaces = (geom: PropGeometry, indices: readonly number[]): PropGeometry => {
  const vertices = [...new Set(indices)];
  const remap = new Map(vertices.map((vertex, index) => [vertex, index]));
  const pick = (stream: ArrayLike<number>, stride: number): number[] =>
    vertices.flatMap((vertex) =>
      Array.from({ length: stride }, (_, channel) => stream[vertex * stride + channel]!),
    );
  return {
    ...(geom.faces
      ? { faces: { edge: pick(geom.faces.edge, 2), st: pick(geom.faces.st, 2) } }
      : {}),
    positions: pick(geom.positions, 3),
    normals: pick(geom.normals, 3),
    uvs: pick(geom.uvs, 2),
    roles: vertices.map((v) => geom.roles[v]!),
    colors: linearVertexColors(pick(geom.colors.values, geom.colors.stride), geom.colors.stride),
    indices: indices.map((vertex) => remap.get(vertex)!),
  };
};

/** Instance the shared faces and let the merged scatter draw carry paint and contact differences. */
export const splitInstancedPropPaint = <Key>(
  variants: ReadonlyMap<Key, PropGeometry>,
): InstancedPropParts<Key> | undefined => {
  const [base, ...others] = variants.values();
  if (!base || others.some((other) => !sameTopology(base, other))) return undefined;
  const shared: number[] = [];
  const painted: number[] = [];
  for (let i = 0; i < base.indices.length; i += 3) {
    const triangle = base.indices.slice(i, i + 3);
    const same = triangle.every((v) => others.every((other) => sameAppearance(base, other, v)));
    (same ? shared : painted).push(...triangle);
  }
  if (!shared.length) return undefined;
  return {
    solid: painted.length ? extractFaces(base, shared) : base,
    paintByModel: new Map(
      painted.length ? [...variants].map(([id, geom]) => [id, extractFaces(geom, painted)]) : [],
    ),
  };
};
