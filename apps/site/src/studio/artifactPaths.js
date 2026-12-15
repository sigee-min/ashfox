/** CLI lines mirror the CLI argument contract: one source positional plus --json. */
export const buildCliSnippet = (entry) =>
  `npx --no-install ashfox check ${entry.sourcePath} --json\nnpx --no-install ashfox build ${entry.sourcePath} --json`;

/** World ZIP entries preserve the same catalog-relative paths as the live preview. */
export const catalogFilePath = (entry) => {
  const pathname = String(entry.outputHref || '').split(/[?#]/u)[0];
  const prefix = '/media/catalog/';
  if (!pathname.startsWith(prefix)) {
    throw new Error(`Catalog entry ${entry.id} has no /media/catalog/ output: ${pathname}`);
  }
  return pathname.slice(prefix.length);
};
