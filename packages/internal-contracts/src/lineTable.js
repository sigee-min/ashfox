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

const clampOffset = (offset, length) => Math.max(0, Math.min(Math.ceil(offset), length));

const freezePosition = (offset, line, lineStart, bounded, length) =>
  Object.freeze({
    offset,
    line,
    column: bounded - lineStart + 1 + Math.max(0, offset - length),
  });

const advanceLineCursor = (source, fromOffset, targetOffset, line, lineStart) => {
  if (targetOffset <= fromOffset) return { line, lineStart };
  let nextLine = line;
  let nextLineStart = lineStart;
  let pos = source.indexOf('\n', fromOffset);
  while (pos !== -1 && pos < targetOffset) {
    nextLine += 1;
    nextLineStart = pos + 1;
    pos = source.indexOf('\n', nextLineStart);
  }
  return { line: nextLine, lineStart: nextLineStart };
};

/** Maps a character offset to { offset, line, column } in O(log N) via binary search. */
const positionInLineTable = (table, offset) => {
  const bounded = clampOffset(offset, table.length);
  const lineIdx = findLineIndex(table.starts, bounded);
  return freezePosition(offset, lineIdx + 1, table.starts[lineIdx], bounded, table.length);
};

/** Computes a frozen SourceSpan { start, end } from an existing LineTable in O(log N). */
const spanInLineTable = (table, start, end) =>
  Object.freeze({
    start: positionInLineTable(table, start),
    end: positionInLineTable(table, end),
  });

/** One-shot helper for computing a SourceSpan in O(1) extra memory without allocating a LineTable. */
const sourceSpanFromLineTable = (source, start, end) => {
  const length = source.length;
  const boundedStart = clampOffset(start, length);
  const boundedEnd = clampOffset(end, length);
  if (boundedStart <= boundedEnd) {
    const first = advanceLineCursor(source, 0, boundedStart, 1, 0);
    const second = advanceLineCursor(source, boundedStart, boundedEnd, first.line, first.lineStart);
    return Object.freeze({
      start: freezePosition(start, first.line, first.lineStart, boundedStart, length),
      end: freezePosition(end, second.line, second.lineStart, boundedEnd, length),
    });
  }
  const first = advanceLineCursor(source, 0, boundedEnd, 1, 0);
  const second = advanceLineCursor(source, boundedEnd, boundedStart, first.line, first.lineStart);
  return Object.freeze({
    start: freezePosition(start, second.line, second.lineStart, boundedStart, length),
    end: freezePosition(end, first.line, first.lineStart, boundedEnd, length),
  });
};

module.exports = {
  createLineTable,
  positionInLineTable,
  sourceSpanFromLineTable,
  spanInLineTable,
};
