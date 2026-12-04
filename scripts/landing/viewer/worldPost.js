import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

/**
 * Outdoor post chain for the world domain (viewer-only, like the atmosphere layer):
 * ground-contact ambient occlusion so voxel terrain, buildings and actors sit in the
 * world, a restrained bloom for fire, lanterns and spell VFX, and a filmic grade
 * (vibrance, split tone, vignette) applied in linear light before tone mapping.
 */
const GradeShader = {
  name: 'WorldGradeShader',
  uniforms: {
    tDiffuse: { value: null },
    uVibrance: { value: 0.22 },
    uContrast: { value: 1.12 },
    uShadowTint: { value: new THREE.Color('#dbe6ff') },
    uHighlightTint: { value: new THREE.Color('#fff1dc') },
    uVignette: { value: 0.22 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uVibrance;
    uniform float uContrast;
    uniform vec3 uShadowTint;
    uniform vec3 uHighlightTint;
    uniform float uVignette;
    varying vec2 vUv;

    void main() {
      vec4 src = texture2D(tDiffuse, vUv);
      vec3 c = max(src.rgb, 0.0);
      float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));

      // Vibrance: lift muted colours more than already-saturated ones.
      float maxc = max(c.r, max(c.g, c.b));
      float minc = min(c.r, min(c.g, c.b));
      float sat = maxc - minc;
      c = mix(vec3(luma), c, 1.0 + uVibrance * (1.0 - clamp(sat * 1.6, 0.0, 1.0)));

      // Split tone: cool shadows, warm highlights (in log-ish luma space).
      float t = smoothstep(0.02, 0.9, luma / (luma + 0.35));
      c *= mix(uShadowTint, uHighlightTint, t);

      // Gentle contrast around mid-grey in a perceptual curve.
      vec3 p = pow(c / (c + 0.18), vec3(1.0));
      p = clamp((p - 0.5) * uContrast + 0.5, 0.0, 0.9999);
      c = 0.18 * p / (1.0 - p);

      // Vignette.
      vec2 d = vUv - 0.5;
      float vig = 1.0 - uVignette * smoothstep(0.25, 0.85, dot(d, d) * 2.2);
      gl_FragColor = vec4(c * vig, src.a);
    }
  `,
};

export const createWorldPost = (renderer, scene) => {
  let composer = null;
  let renderPass = null;
  let gtao = null;
  let disposables = [];
  let enabled = false;
  const size = new THREE.Vector2();

  const build = (camera) => {
    renderer.getSize(size);
    const pr = renderer.getPixelRatio();
    const target = new THREE.WebGLRenderTarget(size.x * pr, size.y * pr, {
      type: THREE.HalfFloatType,
      samples: 4,
    });
    composer = new EffectComposer(renderer, target);
    composer.setPixelRatio(pr);
    composer.setSize(size.x, size.y);

    renderPass = new RenderPass(scene, camera);
    composer.addPass(renderPass);

    // AO at half resolution: voxel creases need contact shading, not fine detail.
    gtao = new GTAOPass(scene, camera, Math.max(1, size.x * 0.5), Math.max(1, size.y * 0.5));
    gtao.output = GTAOPass.OUTPUT.Default;
    gtao.blendIntensity = 0.9;
    gtao.updateGtaoMaterial({
      radius: 1.4,
      distanceExponent: 1.6,
      thickness: 2.4,
      scale: 1.1,
      samples: 12,
      distanceFallOff: 0.9,
      screenSpaceRadius: false,
    });
    gtao.updatePdMaterial({
      lumaPhi: 10,
      depthPhi: 2,
      normalPhi: 3,
      radius: 5,
      rings: 2,
      samples: 12,
    });
    composer.addPass(gtao);

    const bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.16, 0.4, 1.35);
    const grade = new ShaderPass(GradeShader);
    const output = new OutputPass();
    composer.addPass(bloom);
    composer.addPass(grade);
    composer.addPass(output);
    disposables = [target, renderPass, gtao, bloom, grade, output];
  };

  /** Renders through the post chain; returns false when the plain renderer should draw. */
  const render = (camera) => {
    if (!enabled || !camera) return false;
    if (!composer) build(camera);
    renderPass.camera = camera;
    gtao.camera = camera;
    composer.render();
    return true;
  };

  const setSize = (w, h) => {
    if (!composer) return;
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(w, h);
    gtao.setSize(Math.max(1, w * 0.5), Math.max(1, h * 0.5));
  };

  const dispose = () => {
    composer?.dispose();
    for (const item of disposables) item?.dispose?.();
    disposables = [];
    composer = null;
    renderPass = null;
    gtao = null;
  };

  return {
    render,
    setSize,
    setEnabled: (next) => {
      enabled = Boolean(next);
    },
    isEnabled: () => enabled,
    dispose,
  };
};
