// Resolve leaf-first hierarchies without recursion. Each bone inherits the
// cached value of its parent, then contributes its own depth or head priority.
export const indexBonePath = (
  parents: ReadonlyMap<string, string | null> | undefined,
  initial: number,
  inherit: (parentValue: number, id: string) => number,
) => {
  const cache = new Map<string, number>();
  return (start: string | null) => {
    if (start === null) return initial;
    const cached = cache.get(start);
    if (cached !== undefined) return cached;
    const path = new Set<string>();
    let id: string | null = start;
    while (id !== null && !cache.has(id) && !path.has(id)) {
      path.add(id);
      id = parents?.get(id) ?? null;
    }
    let value = id === null ? initial : (cache.get(id) ?? initial);
    for (const ancestor of [...path].reverse()) {
      value = inherit(value, ancestor);
      cache.set(ancestor, value);
    }
    return value;
  };
};
