/** Convert a standard preset ID to its exported design name. Empty segments contribute nothing. */
export const presetDesignName = (id: string): string =>
  id
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
