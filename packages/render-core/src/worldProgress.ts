export const createProgressTracker = (totalCount: number, onProgress?: (p: number) => void) => {
  if (!onProgress || totalCount === 0) return (_index: number, _p: number): void => {};
  const progress = new Float64Array(totalCount);
  let sum = 0;
  return (index: number, p: number): void => {
    sum += p - progress[index]!;
    progress[index] = p;
    onProgress(0.08 + 0.92 * (sum / totalCount));
  };
};
