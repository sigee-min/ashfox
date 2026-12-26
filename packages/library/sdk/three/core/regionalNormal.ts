/** The low three bits select +X, -X, +Y, -Y, +Z, -Z. Bit 3 distinguishes a
 * scalar axis input from ordinary signed normalized shading normals. */
export const regionalNormal = `
vec3 ashfoxNormal(vec3 n) {
  vec3 positive = vec3(8., 10., 12.);
  vec3 axis = vec3(equal(n.xxx, positive)) - vec3(equal(n.xxx, positive + 1.));
  return mix(n, axis, bvec3(n.x >= 8.));
}
`;
