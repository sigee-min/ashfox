import type { SourceSpan } from './contract';
import type { SourceInputDetail } from './failure';

/**
 * Where each key of a lowered source record was written. Kept on an enumerable symbol so
 * record spreads (`{ ...layer }`) carry it through resolution; JSON, digests and key-closed
 * readers (`Object.keys`) never see it. Key `''` is the record's own block.
 */
export const SOURCE_SPANS: unique symbol = Symbol('ashfox.sourceSpans');

interface SpanEntry {
  readonly file: string;
  readonly span: SourceSpan;
}

type SpanTable = Record<string, SpanEntry>;
type Spanned = { [SOURCE_SPANS]?: SpanTable };

/** Records the source span that wrote `key` of a lowered record (`''` = the record itself). */
export const noteSourceSpan = (
  record: object,
  key: string,
  file: string,
  span: SourceSpan,
): void => {
  const target = record as Spanned;
  if (!Object.hasOwn(target, SOURCE_SPANS)) target[SOURCE_SPANS] = {};
  target[SOURCE_SPANS]![key] = { file, span };
};

const tableOf = (value: unknown): SpanTable | undefined =>
  value && typeof value === 'object' ? (value as Spanned)[SOURCE_SPANS] : undefined;

/** Span of one key of a lowered record, or of the record itself when the key is unknown. */
export const keySourceSpan = (record: unknown, key: string): SpanEntry | undefined =>
  tableOf(record)?.[key] ?? tableOf(record)?.[''];

/** Deepest recorded span along a JSON pointer into a lowered source document. */
export const pointerSourceSpan = (root: unknown, pointer: string): SpanEntry | undefined => {
  let current = root;
  let found = tableOf(root)?.[''];
  for (const segment of pointer.split('/').slice(1)) {
    const table = tableOf(current);
    found = table?.[segment] ?? found;
    current =
      current && typeof current === 'object'
        ? (current as Record<string, unknown>)[segment]
        : undefined;
    found = tableOf(current)?.[''] ?? found;
  }
  return found;
};

/**
 * The single locator for pointer-addressed input errors: fills `span` (and the owning file,
 * which differs for records lowered from an imported module) from the lowered document.
 */
export const locateInputDetail = <T extends SourceInputDetail>(root: unknown, detail: T): T => {
  if (detail.span || detail.pointer === undefined) return detail;
  const entry = pointerSourceSpan(root, detail.pointer);
  return entry ? { ...detail, file: entry.file, span: entry.span } : detail;
};

/** Carries the span table of `from` onto a record rebuilt from its entries. */
export const copySourceSpans = <T extends object>(from: unknown, to: T): T => {
  const table = tableOf(from);
  if (table) (to as Spanned)[SOURCE_SPANS] = table;
  return to;
};
