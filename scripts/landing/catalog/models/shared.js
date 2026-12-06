'use strict';

const modelEntry = ([id, genre, category, en, ko], enSum, koSum, tags, opts = {}) => ({
  id,
  genre,
  category,
  featured: Boolean(opts.featured),
  name: { en, ko },
  summary: { en: enSum, ko: koSum },
  tags,
});

module.exports = {
  modelEntry,
};
