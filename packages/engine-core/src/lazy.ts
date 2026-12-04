/** Returns a memoized getter that computes a read-only value at most once on first read. */
export const createLazyValue = <T>(compute: () => T): (() => T) => {
  let cached: { readonly value: T } | undefined;
  return () => {
    if (!cached) cached = { value: compute() };
    return cached.value;
  };
};
