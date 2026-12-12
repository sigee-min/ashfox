// Track whether traversed records and arrays are fully frozen or contain mutable views.
const FROZEN_STATUS = new WeakMap<object, boolean>();

/** Shallow-freezes a value while keeping its mutable static type for builders. */
export const freeze = <T>(value: T): T => Object.freeze(value);

const freezeRecursive = (value: unknown, seen: WeakSet<object>): boolean => {
  if (typeof value !== 'object' || value === null) return true;
  if (ArrayBuffer.isView(value)) return false;
  const status = FROZEN_STATUS.get(value);
  if (status !== undefined) return status;
  if (seen.has(value)) return false;
  seen.add(value);
  const children = Array.isArray(value) ? value : Object.values(value);
  let fullyFrozen = true;
  for (const child of children) {
    if (!freezeRecursive(child, seen)) fullyFrozen = false;
  }
  seen.delete(value);
  Object.freeze(value);
  FROZEN_STATUS.set(value, fullyFrozen);
  return fullyFrozen;
};

/** Freezes records and arrays; native typed-array storage needs a separate ownership boundary. */
export const deepFreeze = <T>(value: T, seen?: WeakSet<object>): T => {
  freezeRecursive(value, seen ?? new WeakSet<object>());
  return value;
};

/** Only engine-traversed trees without mutable views qualify for identity reuse. */
export const isFullyFrozen = (value: object): boolean => FROZEN_STATUS.get(value) === true;
