// Keep up to 96 KiB of reusable token arrays across encodes.
const RETAINED_TOKEN_CAPACITY = 16 * 1024;
const INITIAL_TOKEN_CAPACITY = 64;

export interface TokenArrays {
  readonly syms: Uint16Array;
  readonly lens: Uint16Array;
  readonly dists: Uint16Array;
}

const createTokenArrays = (capacity: number): TokenArrays => ({
  syms: new Uint16Array(capacity),
  lens: new Uint16Array(capacity),
  dists: new Uint16Array(capacity),
});

let retained = createTokenArrays(0);

export const retainedTokenArrays = (): TokenArrays => retained;

export const growTokenArrays = (current: TokenArrays): TokenArrays => {
  const capacity = Math.max(INITIAL_TOKEN_CAPACITY, current.syms.length * 2);
  const next = createTokenArrays(capacity);
  next.syms.set(current.syms);
  next.lens.set(current.lens);
  next.dists.set(current.dists);
  // Larger arrays are local to the current encode, including on failure.
  if (capacity <= RETAINED_TOKEN_CAPACITY) retained = next;
  return next;
};
