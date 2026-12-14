import type { RegisteredSchema } from '@ashfox/internal-contracts';

export const openTags = { kind: 'list', of: { kind: 'tag' }, maxItems: 128 } as const;
export const searchTerms = {
  id: 'search_terms',
  kinds: ['module'],
  since: 1,
  example:
    'ashfox 1 module dictionary { export design Dictionary : search_terms { groups = [[music, melody, tune]]; } }',
  doc: 'Related search words for the exported term.',
  fields: {
    groups: {
      type: { kind: 'list', of: openTags, maxItems: 1024 },
      optional: false,
      doc: 'Each group starts with the query followed by its related terms.',
    },
  },
} as const satisfies RegisteredSchema;
