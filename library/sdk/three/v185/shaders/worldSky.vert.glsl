varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 pos = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = pos.xyww;
}
