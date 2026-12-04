'use strict';

const modelEntry = ([id, genre, category, en, ko], enSum, koSum, motions, tags, opts = {}) => {
  const slug = opts.slug || id.replaceAll('_', '-');
  const exportId = opts.exportId || id;
  return {
    id,
    slug,
    exportId,
    domain: 'model',
    genre,
    category,
    featured: Boolean(opts.featured),
    name: { en, ko },
    summary: { en: enSum, ko: koSum },
    sourcePath: opts.sourcePath || `showcase/assets/models/${id}.ashfox`,
    outputFile: opts.outputFile || `${slug}.glb`,
    ...(opts.previewFile ? { previewFile: opts.previewFile } : {}),
    motions,
    tags,
  };
};

const sellswordsPackSource = (id) => `showcase/packs/sellswords/assets/models/${id}.ashfox`;

module.exports = {
  modelEntry,
  sellswordsPackSource,
};
