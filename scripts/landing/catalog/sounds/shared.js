'use strict';

const mapSoundEntry = ([id, genre, category, featured, en, ko, enSum, koSum, tags]) => ({
  id,
  genre,
  category,
  featured,
  name: { en, ko },
  summary: { en: enSum, ko: koSum },
  tags: ['stereo', 'wav', genre, ...tags],
});

module.exports = {
  mapSoundEntry,
};
