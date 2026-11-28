const DEEPLY_FROZEN = new WeakSet<object>();

/** Shallow-freezes a value while keeping its mutable static type for builders. */
export const freeze = <T>(value: T): T => Object.freeze(value);

const isUnfrozenObject = (value: unknown): value is object =>
  typeof value === 'object' &&
  value !== null &&
  !ArrayBuffer.isView(value) &&
  !DEEPLY_FROZEN.has(value);

const freezeArrayChildren = (value: readonly unknown[], seen: WeakSet<object>): void => {
  for (let index = 0; index < value.length; index += 1) {
    const child = value[index];
    if (typeof child !== 'object' || child === null) continue;
    if (isUnfrozenObject(child)) freezeRecursive(child, seen);
  }
};

const freezeRecordChildren = (record: Record<string, unknown>, seen: WeakSet<object>): void => {
  const keys = Object.keys(record);
  for (let index = 0; index < keys.length; index += 1) {
    const child = record[keys[index]!];
    if (typeof child !== 'object' || child === null) continue;
    if (isUnfrozenObject(child)) freezeRecursive(child, seen);
  }
};

const freezeChildren = (value: object, seen: WeakSet<object>): void => {
  if (Array.isArray(value)) freezeArrayChildren(value, seen);
  else freezeRecordChildren(value as Record<string, unknown>, seen);
};

const freezeRecursive = <T>(value: T, seen: WeakSet<object>): T => {
  if (!isUnfrozenObject(value) || seen.has(value)) return value;
  seen.add(value);
  freezeChildren(value, seen);
  Object.freeze(value);
  DEEPLY_FROZEN.add(value);
  return value;
};

/** Recursively seals a canonical value while preserving object identity. */
export const deepFreeze = <T>(value: T, seen?: WeakSet<object>): T => {
  if (
    typeof value !== 'object' ||
    value === null ||
    ArrayBuffer.isView(value) ||
    DEEPLY_FROZEN.has(value)
  ) {
    return value;
  }
  return freezeRecursive(value, seen ?? new WeakSet<object>());
};
