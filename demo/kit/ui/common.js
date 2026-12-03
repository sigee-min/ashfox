/**
 * Shared helpers for the kit widgets (contract §6.6). Widgets build only from `ui.kit`
 * primitives and the element the host hands them; they never reach `document`.
 */

/** A string from the game table, or `fallback` (default: the key itself). */
export const label = (K, key, fallback = key) => (key && K.S?.[key] != null ? K.S[key] : fallback);

/** Appends a primitive's root to `host`; returns the primitive. */
export const put = (host, prim) => {
  host.appendChild?.(prim.el);
  return prim;
};

/** Disposes every primitive in `list`. */
export const disposeAll = (list) => {
  for (const p of list) p?.dispose?.();
};

/** Display name of a company record. */
export const companyName = (K, c) => label(K, c?.nameKey, c?.kind ?? c?.id ?? '');

/** Round to 2 decimals so models hash stably. */
export const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
