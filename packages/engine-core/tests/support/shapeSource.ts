import type { ShapeSpec } from '../../src/textures/shape/contract';

// Exercise source decoding and rasterization with the same typed geometry.
export const shapeSource = (shape: ShapeSpec) => {
  if (shape.kind === 'rect') {
    const { x, y, width, height, rotation, ...props } = shape;
    return { ...props, at: [x, y], size: [width, height], rotate: rotation };
  }
  if ('x1' in shape) {
    const { x1, y1, x2, y2, ...props } = shape;
    return { ...props, from: [x1, y1], to: [x2, y2] };
  }
  if ('cx' in shape) {
    const { cx, cy, ...props } = shape;
    if ('rotation' in props) {
      const { rotation, ...fields } = props;
      return { ...fields, at: [cx, cy], rotate: rotation };
    }
    return { ...props, at: [cx, cy] };
  }
  return shape;
};
