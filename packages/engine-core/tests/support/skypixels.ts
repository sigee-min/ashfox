import * as THREE from "three";
import {
  createAshfoxWorldAtmosphere,
  createAshfoxWorldPost,
} from "../../../../library/sdk/three/adapters/v185";
import type { LookQualityTier } from "../../../../library/sdk/spec/look";

const renderer = new THREE.WebGLRenderer({ alpha: true });
renderer.setSize(64, 48);
const gl = renderer.getContext();
const pixels = new Uint8Array(
  gl.drawingBufferWidth * gl.drawingBufferHeight * 4,
);

function checkSky(mode: LookQualityTier | "direct"): void {
  const quality = mode === "direct" ? "high" : mode;
  const scene = new THREE.Scene();
  const root = new THREE.Group();
  scene.add(root);
  const camera = new THREE.PerspectiveCamera(55, 4 / 3, 0.1, 200);
  camera.lookAt(0, 1, -1);
  const atmosphere = createAshfoxWorldAtmosphere(scene, renderer, { quality });
  atmosphere.attach(root, camera);
  atmosphere.setEnabled(true);
  atmosphere.updateStill(camera);
  // A missing sky must fail even when the atmosphere normally clears to opaque fog.
  renderer.setClearColor(0, 0);
  const post =
    mode === "direct"
      ? null
      : createAshfoxWorldPost(renderer, scene, { quality });
  post?.setEnabled(true);
  if (post) {
    if (!post.render(camera)) throw new Error("Post pass skipped");
  } else renderer.render(scene, camera);
  gl.readPixels(
    0,
    0,
    gl.drawingBufferWidth,
    gl.drawingBufferHeight,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixels,
  );
  if (gl.getError() !== gl.NO_ERROR) throw new Error("WebGL error");
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] !== 255)
      throw new Error(`Pixel ${i / 4} alpha ${pixels[i + 3]}`);
    if (!pixels[i] && !pixels[i + 1] && !pixels[i + 2])
      throw new Error("Missing sky color");
  }
  post?.dispose();
  atmosphere.dispose();
}

for (const mode of ["direct", "mobile", "balanced", "high", "ultra"] as const) {
  document.body.textContent = mode;
  try {
    checkSky(mode);
  } catch (error) {
    document.body.textContent = `${mode} failed with ${String(error)}`;
    throw error;
  }
}
renderer.dispose();
document.body.textContent = "All sky pixels opaque";
