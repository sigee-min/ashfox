declare module '*.glsl' {
  const source: string;
  export default source;
}

declare var ASHFOX_LOAD_VOXEL_MODULE: (() => Uint8Array) | undefined;
