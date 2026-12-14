export const PAGE_SIZE = 12;

export const pageCount = (total) => Math.max(1, Math.ceil(total / PAGE_SIZE));

/** Page numbers to show: always the first and last, the current one and its neighbours. */
export const pageWindow = (page, pages) => {
  const keep = new Set([1, pages, page - 1, page, page + 1]);
  const out = [];
  for (let n = 1; n <= pages; n += 1) {
    if (!keep.has(n)) continue;
    if (out.length && n - out[out.length - 1] > 1) out.push(0);
    out.push(n);
  }
  return out;
};

