'use strict';

const sellswordsPackSource = (id) => `showcase/packs/sellswords/assets/sounds/${id}.ashfox`;

const mapSoundEntry = ([
  id,
  genre,
  category,
  featured,
  loop,
  en,
  ko,
  enSum,
  koSum,
  altFile,
  tags,
  opts = {},
]) => {
  const slug = id.replaceAll('_', '-');
  return {
    id,
    slug,
    exportId: id,
    domain: 'sound',
    genre,
    category,
    featured,
    loop,
    name: { en, ko },
    summary: { en: enSum, ko: koSum },
    sourcePath: opts.sourcePath || `showcase/assets/sounds/${id}.ashfox`,
    outputFile: `${slug}.wav`,
    waveFile: `${slug}.svg`,
    variant: 'base',
    alternateFile: altFile,
    alternateWaveFile: altFile ? altFile.replace(/\.wav$/, '.svg') : null,
    motions: [],
    tags: ['stereo', 'wav', genre, ...tags],
  };
};

module.exports = {
  mapSoundEntry,
  sellswordsPackSource,
};
