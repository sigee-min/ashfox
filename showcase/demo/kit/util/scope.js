/**
 * Scoped registration into a module-level registry `map`: runs `register()` (which sets
 * `map[id]`) and returns an off that restores the entry `id` had before (or deletes it).
 * Kit instances use it for plugin brains, executors, rules and actions so nothing a game
 * registers outlives its session.
 */
export const scoped = (map, id, register) => {
  const had = map.has(id);
  const prev = map.get(id);
  register();
  return () => {
    if (had) map.set(id, prev);
    else map.delete(id);
  };
};
