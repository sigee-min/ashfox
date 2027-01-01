import { CLOUD_VOLUME_CONFIG } from '../cloudVolume';

const buildCloudFieldFragGlsl = (): string => `
varying vec2 vUv;
uniform vec4 uAshfoxCloudFieldWindow;
uniform vec4 uAshfoxCloudShadow;
uniform vec4 uAshfoxCloudWind;
uniform vec4 uAshfoxCloudAdvect;
uniform vec4 uAshfoxSunVisDir;
void main() {
  vec2 hitXZ = (vUv - 0.5) / max(uAshfoxCloudFieldWindow.z, 0.00001) + uAshfoxCloudFieldWindow.xy;
  vec3 worldPos = vec3(hitXZ.x, uAshfoxCloudFieldWindow.w, hitXZ.y);
  vec3 sunDir = normalize(uAshfoxSunVisDir.xyz);
  float t = ashfoxCloudTransmittance(
    worldPos,
    sunDir,
    uAshfoxCloudShadow.x,
    uAshfoxCloudShadow.y,
    uAshfoxCloudShadow.z,
    uAshfoxCloudAdvect.w,
    uAshfoxCloudWind.z,
    uAshfoxCloudShadow.w,
    uAshfoxCloudAdvect.xy,
    uAshfoxCloudAdvect.z,
    ${CLOUD_VOLUME_CONFIG.fieldLightSteps}
  );
  gl_FragColor = vec4(t, t, t, 1.0);
}
`;

export { buildCloudFieldFragGlsl };
