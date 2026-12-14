/** Convert a standard preset ID to its exported design name. Empty segments contribute nothing. */
export const presetDesignName = (id: string): string =>
  id
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

export const presetLabel = (design: string): string =>
  design.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase();
