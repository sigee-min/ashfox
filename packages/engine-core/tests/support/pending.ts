/** Register with the engine runner and keep direct execution failures visible. */
export const registerTest = (pending: Promise<unknown>): void => {
  const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
    .__ashfoxEngineTestPromises;
  if (Array.isArray(bucket)) bucket.push(pending);
  else
    pending.catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
};
