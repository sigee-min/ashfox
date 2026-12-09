/** Count LF-delimited lines with non-whitespace content, as with split and trim. */
export const countNonEmptySourceLines = (source: string): number => {
  const nonEmptyLine = /\S[^\n]*/gu;
  let count = 0;
  while (nonEmptyLine.test(source)) count += 1;
  return count;
};
