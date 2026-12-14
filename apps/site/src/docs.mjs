import { loadDocumentation } from './documentation.mjs';
import { localeRegistry } from './locales.mjs';
export const loadAllDocumentation = async (docsRoot) => {
  const documents = (
    await Promise.all(localeRegistry.locales.map((locale) => loadDocumentation(docsRoot, locale)))
  ).flat();
  return documents.map((document) => ({
    ...document,
    alternatives: documents
      .filter((page) => page.relativePath === document.relativePath)
      .map((page) => ({
        code: page.locale.code,
        label: page.locale.label,
        route: page.route,
      })),
  }));
};
