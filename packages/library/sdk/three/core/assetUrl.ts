export function resolveRelUrl(rel: string, base?: string): string {
  if (!base || /^[a-z]+:/i.test(rel) || rel.startsWith('/')) return rel;
  const q = base.indexOf('?');
  const h = base.indexOf('#');
  const cut = q >= 0 && h >= 0 ? Math.min(q, h) : Math.max(q, h);
  const clean = cut >= 0 ? base.slice(0, cut) : base;
  const query = q >= 0 ? base.slice(q, h > q ? h : base.length) : '';
  const idx = clean.lastIndexOf('/');
  const out = (idx >= 0 ? clean.slice(0, idx + 1) : '') + rel;
  return query && !out.includes('?') ? `${out}${query}` : out;
}
