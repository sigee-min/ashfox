const difference = (a: Uint8Array, b: Uint8Array): number =>
  a.reduce((sum, pixel, i) => sum + Number(pixel !== b[i]), 0);

export function assertShadowMask(visible: Uint8Array, shadow: Uint8Array) {
  if (visible.length !== shadow.length || difference(visible, shadow) > 3)
    throw new Error('Visible and shadow silhouettes differ');
  if (!visible.some(Boolean)) throw new Error('Visible silhouette is empty');
}
export function assertShadowMotion(initial: Uint8Array, posed: Uint8Array) {
  if (difference(initial, posed) < 4) throw new Error('Animation is absent from the shadow');
}
