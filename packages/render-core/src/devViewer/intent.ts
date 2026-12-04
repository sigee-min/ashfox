/**
 * A viewer's `?entry=` request. Selection is session-wide, so the request is asserted at most once
 * (on the first refresh); afterwards the viewer adopts the server's selection. Re-asserting it on
 * every refresh makes two viewers on different entries re-select each other forever.
 */
export const createEntryIntent = (
  requested: string | null,
): ((selected: string) => string | null) => {
  let pending = requested;
  return (selected) => {
    const id = pending;
    pending = null;
    return id && id !== selected ? id : null;
  };
};
