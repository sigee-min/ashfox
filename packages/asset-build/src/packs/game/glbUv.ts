import { MAX_DECODED_VIEW_BYTES, encodeMeshoptGltfView } from '@ashfox/engine-core/exports/atlas';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  groupVec2Layouts,
  scanVec2,
  type GlbJson,
  type GlbBufferView,
  type Vec2Layout,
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
  layout: Vec2Layout,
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
    componentType: 5126,
    count: layout.count,
    type: 'VEC2',
    min,
    max,
  });
  output.bind(idx);
};

const createWriter = (bytes: Uint8Array, layout: Vec2Layout, output: UvOutput, clone: boolean) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isFloat = clone || layout.isFloat;
  const stride = clone ? 8 : layout.stride;
  const start = clone ? 0 : layout.baseOffset;
  const min = [Infinity, Infinity],
    max = [-Infinity, -Infinity];
  const store = (offset: number, axis: number, value: number) => {
    const rounded = Math.fround(value);
    const stored = isFloat ? rounded : Math.round(clamp01(rounded) * 65535);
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
  const finish = (gltf: GlbJson, append: Append) =>
    finishWriter(gltf, append, layout, output, bytes, clone, min, max);
  return { write, finish };
};

interface ViewPlan {
  readonly bv: GlbBufferView;
  readonly entries: { layout: Vec2Layout; outputs: readonly UvOutput[]; clone: boolean }[];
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
  const groups = groupVec2Layouts(gltf, outputs.keys(), (idx) => {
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
      // One retained view for exclusive lanes, one FLOAT payload per cloned signature.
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

const rewriteView = (gltf: GlbJson, binChunk: Uint8Array, plan: ViewPlan, append: Append) => {
  const raw = decodeViewBytes(plan.bv, binChunk);
  if (!raw) throw new Error('Cannot decode GLB UV bufferView');
  const edited =
    plan.edited && !plan.bv.extensions?.EXT_meshopt_compression ? new Uint8Array(raw) : raw;
  for (const { layout, outputs, clone } of plan.entries) {
    const writers = outputs.map((output) =>
      createWriter(clone ? new Uint8Array(layout.count * 8) : edited, layout, output, clone),
    );
    scanVec2(layout, raw, (u, v, i) => {
      for (const writer of writers) writer.write(u, v, i);
    });
    for (const writer of writers) writer.finish(gltf, append);
  }
  if (plan.edited) appendRewrittenView(plan.bv, edited, append);
};

/** Admit the entire prop before decoding, allocating payloads or editing references. */
export const rewriteVec2AccessorViews = (
  gltf: GlbJson,
  binChunk: Uint8Array,
  outputs: ReadonlyMap<number, readonly UvOutput[]>,
  protectedIndices: ReadonlySet<number>,
  append: Append,
): void => {
  const plans = planViews(gltf, outputs, protectedIndices);
  for (const plan of plans) rewriteView(gltf, binChunk, plan, append);
};
