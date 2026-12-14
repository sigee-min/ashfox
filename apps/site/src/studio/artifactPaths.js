/** CLI lines mirror the CLI argument contract: one source positional plus --json. */
export const buildCliSnippet = (entry) =>
  `npx --no-install ashfox check ${entry.sourcePath} --json\nnpx --no-install ashfox build ${entry.sourcePath} --json`;

/**
 * Path of the downloaded artifact relative to the catalog root. The Download button serves
 * `outputHref`, so engine snippets name exactly that file (worlds keep their chunk folder).
 */
export const catalogFilePath = (entry) => {
  const pathname = String(entry.outputHref || '').split(/[?#]/u)[0];
  const prefix = '/media/catalog/';
  if (!pathname.startsWith(prefix)) {
    throw new Error(`Catalog entry ${entry.id} has no /media/catalog/ output: ${pathname}`);
  }
  return pathname.slice(prefix.length);
};

