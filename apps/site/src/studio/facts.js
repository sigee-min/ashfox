import { formatByteSize } from '../../../../scripts/landing/build/specs.js';

const fill = (text, count) => text.replace('{count}', count);

export const entryName = (entry, lang) => entry.name?.[lang] || entry.name?.en || entry.id;

/** What tells an asset apart at a glance, most useful first; the list shows only the first. */
export const entryFacts = ({ domain, meta }, copy) => {
  const facts = [];
  if (Number.isFinite(meta.triangles))
    facts.push(fill(copy.factTriangles, meta.triangles.toLocaleString('en')));
  else if (Number.isFinite(meta.durationSec))
    facts.push(fill(copy.factSeconds, meta.durationSec.toFixed(2)));
  else facts.push(`${meta.width} × ${meta.height} px`);
  if (domain === 'world') facts.push(`${meta.worldSize} × ${meta.worldSize} m`);
  facts.push(formatByteSize(meta.byteLength));
  return facts;
};
