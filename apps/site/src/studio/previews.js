/** Stills of the 3D assets, rendered by scripts/previews.mjs: [width, height] of each file. */
export const PREVIEW_SIZES = Object.freeze({
  poster: [1280, 960],
  thumb: [160, 120],
});

export const previewHref = ({ sourcePath }, kind) => {
  const stem = sourcePath.slice(sourcePath.lastIndexOf('/') + 1).replace('.ashfox', '');
  return `/assets-previews/${stem.replaceAll('_', '-')}${kind === 'thumb' ? '-thumb' : ''}.webp`;
};
