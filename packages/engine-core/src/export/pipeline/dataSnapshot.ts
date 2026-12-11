import { sealCanonicalBoneFrame, type ProjectDocument } from '../../model';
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

const snapshotArray = (
  value: unknown[],
  prefix: string,
  segment: string | number | null,
  errorMessage: string,
  copies: WeakMap<object, unknown>,
  visiting: WeakSet<object>,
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
    copy[index] = snapshotData(descriptor.value, path, index, errorMessage, copies, visiting);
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

// Deeply frozen canonical TextureRaster descriptors validated as plain, dense,
// accessor-free, cycle-free data without typed arrays retain their object
// identity across per-target snapshots so raster/PNG WeakMap caches hit.
const certifiedRasters = new WeakSet<object>();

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

const certifyImmutableArray = (
  value: unknown[],
  path: string,
  errorMessage: string,
  visiting: WeakSet<object>,
  verified: WeakSet<object>,
): boolean => {
  assertDensePlainArray(value, path, errorMessage);
  visiting.add(value);
  let immutable = true;
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = ownDataDescriptor(
      value,
      String(index),
      path,
      index,
      errorMessage,
      'Export array entries must be own enumerable data fields.',
    );
    if (
      !tryCertifyImmutable(
        descriptor.value,
        formatPath(path, index),
        errorMessage,
        visiting,
        verified,
      )
    ) {
      immutable = false;
      break;
    }
  }
  visiting.delete(value);
  if (immutable) verified.add(value);
  return immutable;
};

const certifyImmutableRecord = (
  value: object,
  path: string,
  errorMessage: string,
  visiting: WeakSet<object>,
  verified: WeakSet<object>,
): boolean => {
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return snapshotError(
      errorMessage,
      path,
      null,
      'Export records must use the plain object prototype.',
    );
  }
  visiting.add(value);
  const keys = Reflect.ownKeys(value);
  let immutable = true;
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
    if (
      !tryCertifyImmutable(
        descriptor.value,
        formatPath(path, key),
        errorMessage,
        visiting,
        verified,
      )
    ) {
      immutable = false;
      break;
    }
  }
  visiting.delete(value);
  if (immutable) verified.add(value);
  return immutable;
};

const tryCertifyImmutable = (
  value: unknown,
  path: string,
  errorMessage: string,
  visiting: WeakSet<object>,
  verified: WeakSet<object>,
): boolean => {
  if (isPrimitiveData(value)) return true;
  if (typeof value !== 'object' || value === null) {
    return snapshotError(
      errorMessage,
      path,
      null,
      'Export fields must contain only canonical data values.',
    );
  }
  if (visiting.has(value)) {
    return snapshotError(errorMessage, path, null, 'Export data must not contain cycles.');
  }
  if (certifiedRasters.has(value) || verified.has(value)) return true;
  if (value instanceof Uint8Array || !Object.isFrozen(value)) return false;
  return Array.isArray(value)
    ? certifyImmutableArray(value, path, errorMessage, visiting, verified)
    : certifyImmutableRecord(value, path, errorMessage, visiting, verified);
};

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
  if (
    certifiedRasters.has(value) ||
    tryCertifyImmutable(value, formatPath(prefix, segment), errorMessage, visiting, new WeakSet())
  ) {
    certifiedRasters.add(value);
    copies.set(value, value);
    return value;
  }
  return snapshotData(value, prefix, segment, errorMessage, copies, visiting, 'none');
};

const snapshotData = (
  value: unknown,
  prefix: string,
  segment: string | number | null,
  errorMessage: string,
  copies: WeakMap<object, unknown>,
  visiting: WeakSet<object>,
  scope: SnapshotScope = 'none',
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
  if (value instanceof Uint8Array && Object.getPrototypeOf(value) === Uint8Array.prototype) {
    const copy = new Uint8Array(value);
    copies.set(value, copy);
    return copy;
  }
  return Array.isArray(value)
    ? snapshotArray(value, prefix, segment, errorMessage, copies, visiting)
    : snapshotRecord(value, prefix, segment, errorMessage, copies, visiting, scope);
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
