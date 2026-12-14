const CODE_PANE_SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  ' ',
  'PageUp',
  'PageDown',
  'Home',
  'End',
]);

/** Scroll keys typed inside a focusable code pane (`pre`) belong to the pane, not the studio. */
export const isCodePaneScrollKey = (event) =>
  CODE_PANE_SCROLL_KEYS.has(event.key) &&
  typeof event.target?.closest === 'function' &&
  event.target.closest('pre') !== null;

