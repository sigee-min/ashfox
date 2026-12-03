/**
 * Component store over platform entities. A component is a plain field `e[name]`; the store
 * keeps one id-ordered index per component name so systems iterate in ascending entity id
 * (determinism rule 5). Removal marks the slot dead; `compact()` (cleanup phase) drops dead
 * slots with a stable filter. `with(...names)` returns a cached dense view of live entities
 * (alive and not dead, unless a name is 'corpse'), invalidated by structural changes, by
 * `touch()` and by a new frame.
 */

const live = (e, withCorpse) => e.alive !== false && (withCorpse || !e.dead);

export const createStore = (game) => {
  const index = new Map(); // name -> { list: (e|null)[], dead: number }
  const attached = new WeakSet();
  const views = new Map();
  let version = 0;
  let viewFrame = -1;
  let viewVersion = -1;

  const slotOf = (name) => {
    let slot = index.get(name);
    if (!slot) {
      slot = { list: [], dead: 0, members: new Set() };
      index.set(name, slot);
    }
    return slot;
  };

  const insert = (slot, e) => {
    const { list } = slot;
    if (slot.members.has(e)) return;
    slot.members.add(e);
    let at = list.length;
    while (at > 0 && (list[at - 1] === null || list[at - 1].id > e.id)) at -= 1;
    if (at === list.length || list.slice(at).every((x) => x === null)) {
      list.push(e);
      return;
    }
    // Rare: a component added to an older entity. Insert by id (null slots stay put).
    list.splice(at, 0, e);
  };

  const drop = (slot, e) => {
    if (!slot.members.delete(e)) return;
    const i = slot.list.indexOf(e);
    if (i < 0) return;
    slot.list[i] = null;
    slot.dead += 1;
  };

  const changed = () => {
    version += 1;
  };

  const add = (e, name, data) => {
    if (data !== undefined) e[name] = data;
    insert(slotOf(name), e);
    changed();
    return e[name];
  };

  const remove = (e, name) => {
    const slot = index.get(name);
    if (slot) drop(slot, e);
    delete e[name];
    changed();
  };

  const has = (e, name) => Boolean(index.get(name)?.members.has(e));

  const freshViews = () => {
    if (viewFrame === game.frame && viewVersion === version) return;
    views.clear();
    viewFrame = game.frame;
    viewVersion = version;
  };

  const view = (names) => {
    freshViews();
    const key = names.join('|');
    const hit = views.get(key);
    if (hit) return hit;
    const slots = names.map((n) => index.get(n));
    let out = [];
    if (slots.every(Boolean)) {
      const withCorpse = names.includes('corpse');
      const base = slots.reduce((a, b) =>
        b.list.length - b.dead < a.list.length - a.dead ? b : a,
      );
      const rest = names.filter((n) => index.get(n) !== base);
      for (const e of base.list) {
        if (!e || !live(e, withCorpse)) continue;
        if (rest.every((n) => index.get(n).members.has(e))) out.push(e);
      }
    }
    out = Object.freeze(out);
    views.set(key, out);
    return out;
  };

  return {
    add,
    remove,
    has,
    get: (e, name) => (has(e, name) ? e[name] : undefined),
    with: (...names) => view(names),
    each: (name, fn) => {
      for (const e of view([name])) fn(e);
    },
    count: (name) => view([name]).length,
    /** Registers a component name so `attach` indexes it when present on an entity. */
    register: (name) => {
      slotOf(name);
    },
    attach: (e) => {
      for (const [name, slot] of index) if (e[name] !== undefined) insert(slot, e);
      attached.add(e);
      changed();
    },
    detach: (e) => {
      for (const slot of index.values()) drop(slot, e);
      attached.delete(e);
      changed();
    },
    isAttached: (e) => attached.has(e),
    /** Invalidates cached views (call after flipping `e.dead` outside the store). */
    touch: changed,
    /** Drops dead slots in place, keeping id order (cleanup phase). */
    compact: () => {
      for (const slot of index.values()) {
        if (slot.dead === 0) continue;
        let w = 0;
        for (const e of slot.list) if (e !== null) slot.list[w++] = e;
        slot.list.length = w;
        slot.dead = 0;
      }
    },
    names: () => [...index.keys()],
    /** Raw slot count including dead slots (tests). */
    slots: (name) => index.get(name)?.list.length ?? 0,
    get version() {
      return version;
    },
  };
};
