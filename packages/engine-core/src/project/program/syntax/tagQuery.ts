export interface TagQuery {
  readonly all?: readonly string[];
  readonly any?: readonly string[];
  readonly none?: readonly string[];
}
const tags = (doc: string) =>
  ({
    type: { kind: 'list', of: { kind: 'tag' }, maxItems: 128 },
    optional: true,
    default: [],
    doc,
  }) as const;
export const tagQueryFields = {
  all: tags('Require every tag.'),
  any: tags('Require at least one listed tag.'),
  none: tags('Exclude these tags.'),
};

export const assetQuery = {
  kinds: ['module'],
  since: 1,
  id: 'asset_query',
  doc: 'Match imported assets.',
  example: 'ashfox 1 module example { export design Example : asset_query { all = [seat]; } }',
  fields: tagQueryFields,
} as const;
