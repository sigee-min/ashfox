import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * Three's GLTFParser reads self.URL synchronously when loading an image. Limit the
 * Node alias to that lookup: WebGLRenderer treats a persistent self as an animation
 * context, even for still renders, and calls its cancelAnimationFrame on disposal.
 */
export const registerHeadlessImageSource = (loader: GLTFLoader): GLTFLoader => {
  if (typeof self !== 'undefined') return loader;
  return loader.register((parser) => {
    const loadImageSource = parser.loadImageSource.bind(parser);
    parser.loadImageSource = (sourceIndex, imageLoader) => {
      if (typeof self !== 'undefined') return loadImageSource(sourceIndex, imageLoader);
      const g = globalThis as { self?: typeof globalThis };
      const previous = Object.getOwnPropertyDescriptor(g, 'self');
      g.self = globalThis;
      try {
        return loadImageSource(sourceIndex, imageLoader);
      } finally {
        if (previous) Object.defineProperty(g, 'self', previous);
        else delete g.self;
      }
    };
    return { name: 'ashfox_headless_image_source' };
  });
};
