import { POM_BOUNDS_LAYOUT } from '../../../../library/sdk/spec/surface';
import { MAX_DECODED_VIEW_BYTES, encodeMeshoptGltfView } from '@ashfox/engine-core/exports/atlas';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  groupUvLayouts,
  scanVec2,
  scanChartBounds,
  type GlbJson,
  type GlbBufferView,
  type UvLayout,
} from './glbCodec';
import { decodeViewBytes } from './glbView';

export interface UvOutput {
  readonly u: (value: number) => number;
  readonly v: (value: number) => number;
  readonly bind: (index: number) => void;
}

type Append = (bytes: Uint8Array) => number;

const appendRewrittenView = (
  bv: GlbBufferView,
  raw: Uint8Array,
  append: (bytes: Uint8Array) => number,
): void => {
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  if (!meshopt) {
    bv.byteOffset = append(raw);
    return;
  }
  const encoded = encodeMeshoptGltfView(raw, meshopt);
  if (!encoded) throw new Error('Cannot recompress rewritten GLB UV bufferView');
  meshopt.byteOffset = append(encoded);
  meshopt.byteLength = encoded.byteLength;
};

const allowsViewMutation = (bv: GlbBufferView): boolean => {
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  return (
    !meshopt || (meshopt.mode === 'ATTRIBUTES' && (!meshopt.filter || meshopt.filter === 'NONE'))
  );
};

const finishWriter = (
  gltf: GlbJson,
  append: Append,
  layout: UvLayout,
  output: UvOutput,
  bytes: Uint8Array,
  clone: boolean,
  min: number[],
  max: number[],
) => {
  if (!clone) {
    if (layout.acc.min) layout.acc.min = min;
    if (layout.acc.max) layout.acc.max = max;
    return;
  }
  const bufferView = gltf.bufferViews!.length;
  gltf.bufferViews!.push({
    buffer: 0,
    byteOffset: append(bytes),
    byteLength: bytes.byteLength,
    target: 34962,
  });
  const idx = gltf.accessors!.length;
  gltf.accessors!.push({
    bufferView,
    count: layout.count,
    ...(layout.isBounds
      ? {
          componentType: POM_BOUNDS_LAYOUT.componentType,
          type: POM_BOUNDS_LAYOUT.type,
          normalized: POM_BOUNDS_LAYOUT.normalized,
        }
      : { componentType: 5126, type: 'VEC2' }),
    min,
    max,
  });
  output.bind(idx);
};

// Round edges outward so FLOAT UVs on chart boundaries remain inside after UNORM16 encoding.
const quantizeBound = (value: number, axis: number) => {
  const rounded = Math.fround(value);
  const edge = axis < 2 ? Math.min(value, rounded) : Math.max(value, rounded);
  const scaled = clamp01(edge) * POM_BOUNDS_LAYOUT.max;
  return axis < 2 ? Math.floor(scaled) : Math.ceil(scaled);
};

export const packUv = (value: number) => Math.round(clamp01(Math.fround(value)) * 65535);

const createWriter = (bytes: Uint8Array, layout: UvLayout, output: UvOutput, clone: boolean) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isFloat = !layout.isBounds && (clone || layout.isFloat);
  const stride = clone ? 8 : layout.stride;
  const start = clone ? 0 : layout.baseOffset;
  const size = layout.isBounds ? POM_BOUNDS_LAYOUT.components : 2;
  const min = Array<number>(size).fill(Infinity),
    max = Array<number>(size).fill(-Infinity);
  const store = (offset: number, axis: number, value: number) => {
    const stored = layout.isBounds
      ? quantizeBound(value, axis)
      : isFloat
        ? Math.fround(value)
        : packUv(value);
    min[axis] = Math.min(min[axis]!, stored);
    max[axis] = Math.max(max[axis]!, stored);
    if (isFloat) view.setFloat32(offset, stored, true);
    else view.setUint16(offset, stored, true);
  };
  const write = (u: number, v: number, i: number) => {
    const off = start + i * stride;
    store(off, 0, output.u(u));
    store(off + (isFloat ? 4 : 2), 1, output.v(v));
  };
  const writeBounds = (u0: number, v0: number, u1: number, v1: number, i: number) => {
    const off = start + i * stride;
    const a = output.u(u0),
      b = output.u(u1),
      c = output.v(v0),
      d = output.v(v1);
    store(off, 0, Math.min(a, b));
    store(off + 2, 1, Math.min(c, d));
    store(off + 4, 2, Math.max(a, b));
    store(off + 6, 3, Math.max(c, d));
  };
  const finish = (gltf: GlbJson, append: Append) =>
    finishWriter(gltf, append, layout, output, bytes, clone, min, max);
  return { write, writeBounds, finish };
};

interface ViewPlan {
  readonly bv: GlbBufferView;
  readonly entries: { layout: UvLayout; outputs: readonly UvOutput[]; clone: boolean }[];
  edited: boolean;
}

const outputBytes = (plan: ViewPlan, clone: boolean, count: number, variants: number) => {
  if (clone) return count * 8 * variants;
  return plan.edited ? 0 : plan.bv.byteLength;
};

const planViews = (
  gltf: GlbJson,
  outputs: ReadonlyMap<number, readonly UvOutput[]>,
  protectedIndices: ReadonlySet<number>,
) => {
  const groups = groupUvLayouts(gltf, outputs.keys(), (idx) => {
    throw new Error(`Unsupported GLB UV accessor ${idx}`);
  });
  const plans: ViewPlan[] = [];
  let remaining = MAX_DECODED_VIEW_BYTES;
  for (const [view, layouts] of groups) {
    const bv = gltf.bufferViews![view]!;
    const plan: ViewPlan = { bv, entries: [], edited: false };
    for (const [idx, layout] of layouts) {
      const targets = outputs.get(idx)!;
      const clone = targets.length !== 1 || protectedIndices.has(idx) || !allowsViewMutation(bv);
      // One retained view for exclusive lanes, one eight-byte-per-vertex payload per cloned signature.
      const bytes = outputBytes(plan, clone, layout.count, targets.length);
      if (!Number.isSafeInteger(bytes) || bytes > remaining)
        throw new Error('GLB UV rewrite exceeds byte budget');
      remaining -= bytes;
      if (!clone) plan.edited = true;
      plan.entries.push({ layout, outputs: targets, clone });
    }
    plans.push(plan);
  }
  return plans;
};

const writeLayout = (
  layout: UvLayout,
  raw: Uint8Array,
  writers: ReturnType<typeof createWriter>[],
) => {
  if (layout.isBounds)
    scanChartBounds(layout, raw, (a, b, c, d, i) => {
      for (const writer of writers) writer.writeBounds(a, b, c, d, i);
    });
  else
    scanVec2(layout, raw, (u, v, i) => {
      for (const writer of writers) writer.write(u, v, i);
    });
};
const rewriteView = (gltf: GlbJson, binChunk: Uint8Array, plan: ViewPlan, append: Append) => {
  const raw = decodeViewBytes(plan.bv, binChunk);
  if (!raw) throw new Error('Cannot decode GLB UV bufferView');
  const edited =
    plan.edited && !plan.bv.extensions?.EXT_meshopt_compression ? new Uint8Array(raw) : raw;
  for (const { layout, outputs, clone } of plan.entries) {
    const writers = outputs.map((output) =>
      createWriter(clone ? new Uint8Array(layout.count * 8) : edited, layout, output, clone),
    );
    writeLayout(layout, raw, writers);
    for (const writer of writers) writer.finish(gltf, append);
  }
  if (plan.edited) appendRewrittenView(plan.bv, edited, append);
};

/** Admit the entire prop before decoding, allocating payloads or editing references. */
export const rewriteUvAccessorViews = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  outputs: ReadonlyMap<number, readonly UvOutput[]>,
  protectedIndices: ReadonlySet<number>,
  append: Append,
): void => {
  const plans = planViews(gltf, outputs, protectedIndices);
  for (const plan of plans) rewriteView(gltf, binChunk, plan, append);
};
