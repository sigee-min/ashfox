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

export const normalizeTags = ({ all = [], any = [], none = [] }: TagQuery) => {
  // Charge every supplied term, even when repeated, without flattening the query.
  let rows = 0;
  const clause = (names: readonly string[]) => {
    const distinct = new Set<string>();
    for (const name of names) {
      rows += name.length + 1;
      distinct.add(name);
    }
    return distinct;
  };
  const required = clause(all);
  const alternatives = clause(any);
  const excluded = clause(none);
  return { rows, required, alternatives, excluded };
};

export const matchesTags = (
  { required, alternatives, excluded }: ReturnType<typeof normalizeTags>,
  tags: readonly string[],
) => {
  if (required.size > tags.length) return false;
  const present = new Set(tags);
  for (const tag of required) if (!present.has(tag)) return false;
  for (const tag of excluded) if (present.has(tag)) return false;
  for (const tag of alternatives) if (present.has(tag)) return true;
  return !alternatives.size;
};

export const tagMatcher = (query: TagQuery) => {
  const clauses = normalizeTags(query);
  return (tags: readonly string[]) => matchesTags(clauses, tags);
};
