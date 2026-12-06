declare const ASHFOX_DOCS: Readonly<Record<string, string>> | undefined;

export const readDocsMarkdown = (topic: string): string | null => {
  if (typeof ASHFOX_DOCS !== 'object' || ASHFOX_DOCS === null) return null;
  const content = ASHFOX_DOCS[topic];
  return typeof content === 'string' ? content : null;
};
