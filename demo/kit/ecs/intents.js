/**
 * Intent queue (D7): every non-physical player choice (hire, assign, order, buy, use, ...)
 * is pushed as `{ frame, kind, payload }` and applied FIFO at the start of the next fixed
 * step (clock phase, order 2.0), at most 32 per step; the rest rolls over. Each applied
 * intent is logged with its result so a run can be replayed from the log. Scripted input may
 * carry intents (`input.takeIntents()`), pulled at drain time.
 */

const MAX_PER_STEP = 32;
const LOG_CAP = 4096;

export const createIntents = (game) => {
  const queue = [];
  const handlers = new Map();
  const log = [];

  const push = (kind, payload = null) => {
    if (typeof kind !== 'string' || !kind) return false;
    queue.push({ frame: game.frame, kind, payload });
    return true;
  };

  const apply = (K, item) => {
    const handler = handlers.get(item.kind);
    let res = 'unhandled';
    if (handler) {
      try {
        res = handler(K, item.payload);
      } catch (err) {
        res = `error: ${err instanceof Error ? err.message : String(err)}`;
        game.errors = (game.errors || 0) + 1;
        game.emit('error', { where: 'system', name: `intent:${item.kind}`, err });
      }
    }
    const ok = res === true;
    const entry = { frame: item.frame, at: game.frame, kind: item.kind, payload: item.payload, ok };
    if (!ok) entry.reason = typeof res === 'string' ? res : 'rejected';
    log.push(entry);
    if (log.length > LOG_CAP) log.shift();
    game.emit('intent', entry);
    return entry;
  };

  const drain = (K) => {
    const taken = K?.svc?.input?.takeIntents?.();
    if (Array.isArray(taken)) for (const it of taken) push(it?.kind, it?.payload ?? null);
    const n = Math.min(queue.length, MAX_PER_STEP);
    for (let i = 0; i < n; i += 1) apply(K, queue.shift());
    return n;
  };

  return {
    push,
    /** One handler per kind: `handler(K, payload) → true | reason string`. */
    on: (kind, handler) => {
      handlers.set(kind, handler);
      return () => {
        if (handlers.get(kind) === handler) handlers.delete(kind);
      };
    },
    has: (kind) => handlers.has(kind),
    drain,
    log,
    get pending() {
      return queue.length;
    },
    clear: () => {
      queue.length = 0;
    },
  };
};

/** Kit module: mounts the queue as `K.intents` and drains it at clock 2.0. */
export default {
  id: 'intents',
  install(K) {
    K.systems.add({
      id: 'intents_drain',
      phase: 'clock',
      order: 2,
      run: (k) => k.intents.drain(k),
    });
    return K.intents;
  },
};
