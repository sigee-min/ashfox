'use strict';

/** Builds an immutable O(log N) line-start index table for a source string. */
const createLineTable = (source) => {
  const starts = [0];
  let pos = source.indexOf('\n');
  while (pos !== -1) {
    starts.push(pos + 1);
    pos = source.indexOf('\n', pos + 1);
  }
  return Object.freeze({
    length: source.length,
    starts: Object.freeze(starts),
  });
};

const findLineIndex = (starts, bounded) => {
  let lo = 0;
  let hi = starts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= bounded) lo = mid;
    else hi = mid;
  }
  return lo;
};

/** Maps a character offset to { offset, line, column } in O(log N) via binary search. */
const positionInLineTable = (table, offset) => {
  const bounded = Math.max(0, Math.min(Math.ceil(offset), table.length));
  const lineIdx = findLineIndex(table.starts, bounded);
  return Object.freeze({
    offset,
    line: lineIdx + 1,
    column: bounded - table.starts[lineIdx] + 1 + Math.max(0, offset - table.length),
  });
};

/** Computes a frozen SourceSpan { start, end } from an existing LineTable in O(log N). */
const spanInLineTable = (table, start, end) =>
  Object.freeze({
    start: positionInLineTable(table, start),
    end: positionInLineTable(table, end),
  });

/** One-shot helper for computing a SourceSpan from source text via O(log N) LineTable. */
const sourceSpanFromLineTable = (source, start, end) =>
  spanInLineTable(createLineTable(source), start, end);

module.exports = {
  createLineTable,
  positionInLineTable,
  sourceSpanFromLineTable,
  spanInLineTable,
};
