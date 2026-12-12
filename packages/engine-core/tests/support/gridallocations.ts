/** Count element storage during synchronous compiler stages, including TypedArray.from. */
export const measureGridAllocations = <T>(run: () => T) => {
  const floats = globalThis.Float32Array;
  const bytes = globalThis.Uint8Array;
  const lengths: number[] = [];
  const track = <C extends typeof floats | typeof bytes>(ctor: C): C =>
    new Proxy(ctor, {
      construct(target, args) {
        const array = Reflect.construct(target, args);
        lengths.push(array.length);
        return array;
      },
    });
  try {
    globalThis.Float32Array = track(floats);
    globalThis.Uint8Array = track(bytes);
    return { result: run(), lengths };
  } finally {
    globalThis.Float32Array = floats;
    globalThis.Uint8Array = bytes;
  }
};
