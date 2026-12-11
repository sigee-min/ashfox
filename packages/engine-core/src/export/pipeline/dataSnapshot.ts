import {
  isSealedCanonicalTextureRaster,
  registerSealedTextureRasterSnapshot,
  sealCanonicalBoneFrame,
  type ProjectDocument,
} from '../../model';
import { ProjectExportError } from '../contract';

const formatPath = (prefix: string, segment: string | number): string => `${prefix}.${segment}`;

const snapshotError = (
  errorMessage: string,
  prefix: string,
  segment: string | number | null,
  message: string,
): never => {
  const path = segment === null ? prefix : formatPath(prefix, segment);
  throw new ProjectExportError(errorMessage, [
    {
      code: 'format.unsupported_data',
      severity: 'error',
      path,
      message,
    },
  ]);
};

const ownDataDescriptor = (
  target: object,
  key: string,
  prefix: string,
  segment: string | number,
  errorMessage: string,
  descriptorMessage: string,
): PropertyDescriptor => {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (
    descriptor === undefined ||
    !descriptor.enumerable ||
    !Object.prototype.hasOwnProperty.call(descriptor, 'value')
  ) {
    return snapshotError(errorMessage, prefix, segment, descriptorMessage);
  }
  return descriptor;
};

const assertDensePlainArray = (value: unknown[], path: string, errorMessage: string): void => {
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    snapshotError(errorMessage, path, null, 'Export arrays must use the plain array prototype.');
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== value.length + 1 || ownKeys[value.length] !== 'length') {
    snapshotError(
      errorMessage,
      path,
      null,
      'Export arrays must be dense and contain no extra fields.',
    );
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      snapshotError(
        errorMessage,
        path,
        null,
        'Export arrays must be dense and contain no extra fields.',
      );
    }
  }
};

interface SnapshotState {
  hasMutableOrSharedRef: boolean;
}

const snapshotArray = (
  value: unknown[],
  prefix: string,
  segment: string | number | null,
  errorMessage: string,
  copies: WeakMap<object, unknown>,
  visiting: WeakSet<object>,
  state?: SnapshotState,
): readonly unknown[] => {
  const path = segment === null ? prefix : formatPath(prefix, segment);
  assertDensePlainArray(value, path, errorMessage);
  const copy = new Array<unknown>(value.length);
  copies.set(value, copy);
  visiting.add(value);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = ownDataDescriptor(
      value,
      String(index),
      path,
      index,
      errorMessage,
      'Export array entries must be own enumerable data fields.',
    );
    copy[index] = snapshotData(
      descriptor.value,
      path,
      index,
      errorMessage,
      copies,
      visiting,
      'none',
      state,
    );
  }
  visiting.delete(value);
  return Object.freeze(copy);
};

type SnapshotScope = 'none' | 'document' | 'textures' | 'texture';

const nextScope = (scope: SnapshotScope, key: string): SnapshotScope => {
  if (scope === 'document' && key === 'textures') return 'textures';
  if (scope === 'textures') return 'texture';
  return 'none';
};

const assignRecordField = (copy: Record<string, unknown>, key: string, snapped: unknown): void => {
  if (key === '__proto__') {
    Object.defineProperty(copy, key, {
      configurable: false,
      enumerable: true,
      writable: false,
      value: snapped,
    });
  } else {
    copy[key] = snapped;
  }
};

const snapshotRecord = (
  value: object,
  prefix: string,
  segment: string | number | null,
  errorMessage: string,
  copies: WeakMap<object, unknown>,
  visiting: WeakSet<object>,
  scope: SnapshotScope,
  state?: SnapshotState,
): Record<string, unknown> => {
  const path = segment === null ? prefix : formatPath(prefix, segment);
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return snapshotError(
      errorMessage,
      path,
      null,
      'Export records must use the plain object prototype.',
    );
  }
  const copy: Record<string, unknown> = {};
  copies.set(value, copy);
  visiting.add(value);
  const keys = Reflect.ownKeys(value);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (typeof key !== 'string') {
      return snapshotError(
        errorMessage,
        path,
        null,
        'Export records must not contain symbol keys.',
      );
    }
    const descriptor = ownDataDescriptor(
      value,
      key,
      path,
      key,
      errorMessage,
      'Export fields must be own enumerable data properties.',
    );
    const snapped =
      scope === 'texture' && key === 'raster'
        ? snapshotTextureRaster(descriptor.value, path, key, errorMessage, copies, visiting)
        : snapshotData(
            descriptor.value,
            path,
            key,
            errorMessage,
            copies,
            visiting,
            nextScope(scope, key),
            state,
          );
    assignRecordField(copy, key, snapped);
  }
  visiting.delete(value);
  return Object.freeze(copy);
};

const isPrimitiveData = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean';

// Zero-copy reuse is restricted to TextureRaster subtrees whose inert ownership
// was established by engine-core's canonical construction or snapshot authority.
// Foreign inputs (including frozen Proxies and caller-frozen records) always go
// through the descriptor-only copy boundary.
const snapshotTextureRaster = (
  value: unknown,
  prefix: string,
  segment: string,
  errorMessage: string,
  copies: WeakMap<object, unknown>,
  visiting: WeakSet<object>,
): unknown => {
  if (isPrimitiveData(value)) return value;
  if (typeof value !== 'object' || value === null) {
    return snapshotError(
      errorMessage,
      prefix,
      segment,
      'Export fields must contain only canonical data values.',
    );
  }
  const existing = copies.get(value);
  if (existing !== undefined) {
    if (visiting.has(value)) {
      return snapshotError(errorMessage, prefix, segment, 'Export data must not contain cycles.');
    }
    return existing;
  }
  if (isSealedCanonicalTextureRaster(value)) {
    copies.set(value, value);
    return value;
  }
  const state: SnapshotState = { hasMutableOrSharedRef: false };
  const snapped = snapshotData(
    value,
    prefix,
    segment,
    errorMessage,
    copies,
    visiting,
    'none',
    state,
  );
  if (
    !state.hasMutableOrSharedRef &&
    typeof snapped === 'object' &&
    snapped !== null &&
    !Array.isArray(snapped)
  ) {
    registerSealedTextureRasterSnapshot(snapped);
  }
  return snapped;
};

const snapshotData = (
  value: unknown,
  prefix: string,
  segment: string | number | null,
  errorMessage: string,
  copies: WeakMap<object, unknown>,
  visiting: WeakSet<object>,
  scope: SnapshotScope = 'none',
  state?: SnapshotState,
): unknown => {
  if (isPrimitiveData(value)) return value;
  if (typeof value !== 'object' || value === null) {
    return snapshotError(
      errorMessage,
      prefix,
      segment,
      'Export fields must contain only canonical data values.',
    );
  }
  const existing = copies.get(value);
  if (existing !== undefined) {
    if (visiting.has(value)) {
      return snapshotError(errorMessage, prefix, segment, 'Export data must not contain cycles.');
    }
    if (state !== undefined) state.hasMutableOrSharedRef = true;
    return existing;
  }
  if (value instanceof Uint8Array && Object.getPrototypeOf(value) === Uint8Array.prototype) {
    if (state !== undefined) state.hasMutableOrSharedRef = true;
    const copy = new Uint8Array(value);
    copies.set(value, copy);
    return copy;
  }
  return Array.isArray(value)
    ? snapshotArray(value, prefix, segment, errorMessage, copies, visiting, state)
    : snapshotRecord(value, prefix, segment, errorMessage, copies, visiting, scope, state);
};

/** Exact descriptor-based copy with no aliases into caller-owned data. */
export const snapshotExportData = <T>(value: T, path: string, errorMessage: string): T =>
  snapshotData(value, path, null, errorMessage, new WeakMap(), new WeakSet(), 'none') as T;

/** Snapshots a canonical document and seals every bone frame on the immutable copy. */
export const snapshotSealedDocument = <T extends ProjectDocument>(
  document: T,
  path: string,
  errorMessage: string,
): T => {
  const snapshot = snapshotData(
    document,
    path,
    null,
    errorMessage,
    new WeakMap(),
    new WeakSet(),
    'document',
  ) as T;
  for (const node of Object.values(snapshot.scene.nodes)) {
    if (node.kind === 'bone') sealCanonicalBoneFrame(node);
  }
  return snapshot;
};
