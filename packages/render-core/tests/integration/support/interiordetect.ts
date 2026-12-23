// Rendered interior defect detectors over linear light before tone mapping; highlight detail alone
// reads the display output. `captureLinear` and `distanceMaterial` run in the browser; the measures
// run in Node on the decoded frames.
import * as THREE from 'three';
import { encodeBase64Bytes } from '../../../../internal-contracts/src';

/** RGBA rows from the bottom up; alpha 0 marks a pixel without geometry. */
export type Frame<Data = Float32Array> = { width: number; height: number; data: Data };
export type Pixel = readonly [number, number];

/** A float render target receives neither tone mapping nor output color conversion. */
export const captureLinear = (
  renderer: THREE.WebGLRenderer,
  width: number,
  height: number,
  draw: () => void,
): Frame<string> => {
  const target = new THREE.WebGLRenderTarget(width, height, { type: THREE.FloatType });
  const pixels = new Float32Array(width * height * 4);
  renderer.setRenderTarget(target);
  renderer.setClearColor(0, 0);
  draw();
  renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
  renderer.setRenderTarget(null);
  target.dispose();
  return { width, height, data: encodeBase64Bytes(new Uint8Array(pixels.buffer)) };
};

/** Scene override that writes view distance for `contactGap`; clipping planes still apply. */
export const distanceMaterial = (): THREE.MeshBasicMaterial => {
  const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      'gl_FragColor = vec4(vec3(1.0 / gl_FragCoord.w), 1.0); return;',
    );
  };
  return material;
};

export const decodeFrame = ({ data, ...size }: Frame<string>): Frame => ({
  ...size,
  data: new Float32Array(new Uint8Array(Buffer.from(data, 'base64')).buffer),
});

const luminance = ({ data }: Frame, i: number): number =>
  0.2126 * data[i * 4]! + 0.7152 * data[i * 4 + 1]! + 0.0722 * data[i * 4 + 2]!;
export const luminances = (frame: Frame): number[] =>
  Array.from({ length: frame.width * frame.height }, (_, i) => luminance(frame, i));
const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const index = ({ width }: Frame, [x, y]: Pixel): number => Math.round(y) * width + Math.round(x);

/** Mean luminance of the 5x5 pixels around a point. */
export const patch = (frame: Frame, [x, y]: Pixel): number => {
  const near = Array.from({ length: 25 }, (_, i) => [x - 2 + (i % 5), y - 2 + ((i / 5) | 0)]);
  return sum(near.map(([px, py]) => luminance(frame, index(frame, [px!, py!])))) / near.length;
};
export const ratio = (frame: Frame, a: Pixel, b: Pixel): number =>
  patch(frame, a) / Math.max(patch(frame, b), 1e-6);

/** Michelson contrast of two parts of one target, as seen through whatever stands before it. */
export const contrast = (frame: Frame, a: Pixel, b: Pixel): number =>
  Math.abs(patch(frame, a) - patch(frame, b)) / Math.max(patch(frame, a) + patch(frame, b), 1e-6);

/** Share of expected visible points at which the frame shows any geometry. */
export const coverage = (frame: Frame, points: readonly Pixel[]): number =>
  points.filter((point) => frame.data[index(frame, point) * 4 + 3]! > 0).length / points.length;

/**
 * Smallest rise between neighbouring steps of a known bright ramp, in code values of one engine's
 * own 8-bit display output. Retained detail keeps the steps apart; a saturated plateau does not.
 */
export const highlightStep = (display: Frame, steps: readonly Pixel[]): number => {
  const codes = steps.map((step) => patch(display, step));
  return Math.min(...codes.slice(1).map((code, i) => code - codes[i]!));
};

/** Per-pixel standard deviation over sub-pixel camera moves, as a share of the mean luminance. */
export const temporalDeviation = (frames: readonly Frame[]): number => {
  const all = frames.map(luminances);
  const deviations = all[0]!.map((_, i) => {
    const mean = sum(all.map((f) => f[i]!)) / all.length;
    return Math.sqrt(sum(all.map((f) => (f[i]! - mean) ** 2)) / all.length);
  });
  return sum(deviations) / Math.max(sum(all.map(sum)) / all.length, 1e-6);
};

/**
 * Median step in view distance below a prop's lowest pixel, from two `distanceMaterial` frames: the
 * prop alone and the scene without it. A supported prop meets its support; a floating one does not.
 */
export const contactGap = (prop: Frame, support: Frame): number => {
  const gaps = Array.from({ length: prop.width }, (_, x) => {
    let y = 0;
    while (y < prop.height && prop.data[index(prop, [x, y]) * 4 + 3] === 0) y += 1;
    if (y === 0 || y === prop.height) return [];
    const below = support.data[index(prop, [x, y - 1]) * 4]!;
    return [below - prop.data[index(prop, [x, y]) * 4]!];
  }).flat();
  return gaps.sort((a, b) => a - b)[gaps.length >> 1] ?? Infinity;
};
