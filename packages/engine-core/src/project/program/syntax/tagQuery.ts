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
