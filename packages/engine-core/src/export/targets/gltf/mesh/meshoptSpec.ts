/** Descriptor for encoding or decoding a single `EXT_meshopt_compression` bufferView. */
export interface MeshoptViewSpec {
  readonly count: number;
  readonly byteStride: number;
  readonly mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
  readonly filter?: 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL';
}

/** Limit each decoded view and expanded UV array to 64 MiB. */
export const MAX_DECODED_VIEW_BYTES = 64 * 1024 * 1024;

const validMeshoptLayout = ({
  count,
  byteStride,
  mode,
  filter = 'NONE',
}: MeshoptViewSpec): boolean => {
  if (mode !== 'ATTRIBUTES') {
    return (
      (mode === 'INDICES' || (mode === 'TRIANGLES' && count % 3 === 0)) &&
      (byteStride === 2 || byteStride === 4) &&
      filter === 'NONE'
    );
  }
  if (byteStride <= 0 || byteStride > 256 || byteStride % 4 !== 0) return false;
  if (filter === 'OCTAHEDRAL') return byteStride === 4 || byteStride === 8;
  if (filter === 'QUATERNION') return byteStride === 8;
  return filter === 'NONE' || filter === 'EXPONENTIAL';
};

export const meshoptDecodedSize = (spec: MeshoptViewSpec): number | null => {
  const { count, byteStride } = spec;
  if (!Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(byteStride)) return null;
  if (!validMeshoptLayout(spec)) return null;
  const size = count * byteStride;
  return size <= MAX_DECODED_VIEW_BYTES ? size : null;
};

/** The raw encoder does not apply the decoder's attribute post-filters. */
export const canEncodeMeshoptView = (spec: MeshoptViewSpec, byteLength: number): boolean =>
  (spec.filter === undefined || spec.filter === 'NONE') && meshoptDecodedSize(spec) === byteLength;
