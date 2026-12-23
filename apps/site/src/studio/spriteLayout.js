export const NINE_SLICE_PREVIEW_BOUNDS = Object.freeze({
  width: Object.freeze({ min: 80, max: 400, defaultValue: 288 }),
  height: Object.freeze({ min: 64, max: 260, defaultValue: 176 }),
});

export const clampNineSliceAxis = (axis, value) => {
  const bounds = NINE_SLICE_PREVIEW_BOUNDS[axis];
  if (!Number.isFinite(value)) return bounds.defaultValue;
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(value)));
};

/** Whole steps only, so a source pixel always covers a square of screen pixels. */
export const ZOOM_STEPS = Object.freeze([1, 2, 4, 8]);

const FRAME_PADDING = 48;

/** The largest step at which the picture fits its frame; a repeated tile shows three in a row. */
export const fitZoom = (picture, { clientWidth, clientHeight }, repeated) => {
  const room = repeated
    ? clientWidth / (picture.width * 3)
    : Math.min(
        (clientWidth - FRAME_PADDING) / picture.width,
        (clientHeight - FRAME_PADDING) / picture.height,
      );
  return ZOOM_STEPS.findLast((step) => step <= room) ?? ZOOM_STEPS[0];
};
