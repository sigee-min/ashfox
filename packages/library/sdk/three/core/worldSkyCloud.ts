import * as THREE from 'three';
import { threeAdapter, withRenderState } from './adapter';

type SkyInputs = THREE.ShaderMaterial['uniforms'];
// Four stops of headroom in both half-float targets. A power of two preserves the significand.
export const SKY_RADIANCE_UNIT = 16;
const SKY_SIDE = 1026;
const SKY_STRIPS = 16;

export const createSkyMaterial = (uniforms: SkyInputs): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    name: 'world_sky',
    defines: { ASHFOX_INDIRECT_SKY: 1 },
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms,
    vertexShader: threeAdapter().shaders.worldSkyVert,
    fragmentShader: threeAdapter().shaders.worldSkyFrag,
  });

export const createSkyDomeMaterial = (uniforms: SkyInputs): THREE.ShaderMaterial => {
  const material = createSkyMaterial(uniforms);
  material.defines = {};
  return material;
};

export const createSkyMapMaterial = (uniforms: SkyInputs): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    name: 'world_sky_bake',
    defines: { ASHFOX_SKY_BAKE: 1 },
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms,
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: threeAdapter().shaders.worldSkyFrag,
  });

function skySlices(width: number, height: number) {
  return new THREE.WebGLArrayRenderTarget(width, height, 3, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
}

// The table advances independently of the map. Freeze its small set of terms with each round.
function captureSkyInputs(from: SkyInputs, to: SkyInputs) {
  for (const [key, uniform] of Object.entries(from)) {
    if (key === 'uSkyLut') continue;
    const value = uniform.value;
    to[key] = { value: value?.clone ? value.clone() : value };
  }
}

export function createSkyMapTargets(tableWidth: number, tableHeight: number) {
  const atlas = skySlices(SKY_SIDE, SKY_SIDE);
  const terms = skySlices(tableWidth, tableHeight);
  return {
    atlas,
    terms,
    dispose() {
      atlas.dispose();
      terms.dispose();
    },
  };
}

export interface SkyBakeLease<T> {
  readonly value: T;
  release(): void;
}

type SkyMapLease = SkyBakeLease<ReturnType<typeof createSkyMapTargets>>;
type AcquireSkyMap = (renderer: THREE.WebGLRenderer) => SkyMapLease;

function createDirectionalSky(inputs: SkyInputs, acquire: AcquireSkyMap) {
  let targets: SkyMapLease | undefined;
  const slice = { value: 0 };
  const bakeSlice = { value: 0 };
  const common = {
    uSkyUnit: { value: SKY_RADIANCE_UNIT },
    uSkyTerms: { value: null as THREE.Texture | null },
  };
  const uniforms = {
    ...inputs,
    ...common,
    uSkyMap: { value: null as THREE.Texture | null },
    uSkySlice: slice,
    uSunDir: { value: new THREE.Vector3() },
    uDirectNormal: { value: new THREE.Color() },
    uZenith: { value: new THREE.Color() },
  };
  const moments: SkyInputs[] = [{}, {}, {}];
  const bake = createSkyMapMaterial({ ...common, uSkySlice: bakeSlice });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bake);
  quad.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(quad);
  const flat = new THREE.OrthographicCamera();
  const offset = new THREE.Vector3();
  let current = 0,
    previous = 0,
    strip = 0;
  let cut = true,
    pending = true;
  let owner: THREE.WebGLRenderer | undefined;
  const invalidate = () => {
    cut = true;
  };
  const release = () => {
    owner?.domElement?.removeEventListener('webglcontextlost', invalidate);
    owner = undefined;
    targets?.release();
    targets = undefined;
    uniforms.uSkyMap.value = common.uSkyTerms.value = null;
    invalidate();
  };
  const publish = () => {
    const t = strip / SKY_STRIPS;
    const a = moments[previous]!,
      b = moments[current]!;
    slice.value = previous + (previous === current ? 0 : t);
    uniforms.uSunDir.value.lerpVectors(a.uSunDir!.value, b.uSunDir!.value, t).normalize();
    uniforms.uDirectNormal.value.lerpColors(a.uDirectNormal!.value, b.uDirectNormal!.value, t);
    uniforms.uZenith.value.lerpColors(a.uZenith!.value, b.uZenith!.value, t);
  };
  const draw = (renderer: THREE.WebGLRenderer) => {
    if (owner !== renderer) {
      if (owner) release();
      owner = renderer;
      owner.domElement?.addEventListener('webglcontextlost', invalidate);
    }
    if (!cut && !pending) return;
    if (!targets) {
      targets = acquire(renderer);
      uniforms.uSkyMap.value = targets.value.atlas.texture;
      common.uSkyTerms.value = targets.value.terms.texture;
    }
    const { atlas, terms } = targets.value;
    const next = (current + 1) % 3;
    const start = cut ? 0 : strip;
    const end = cut ? SKY_STRIPS : start + 1;
    const y = Math.floor((SKY_SIDE * start) / SKY_STRIPS);
    atlas.viewport.set(0, y, SKY_SIDE, Math.floor((SKY_SIDE * end) / SKY_STRIPS) - y);
    const { autoReset } = renderer.info;
    try {
      renderer.info.autoReset = false;
      withRenderState(renderer, () => {
        renderer.autoClear = false;
        if (start === 0) {
          captureSkyInputs(inputs, moments[next]!);
          Object.assign(bake.uniforms, moments[next]);
          bakeSlice.value = next;
          renderer.initRenderTarget(terms);
          renderer.copyTextureToTexture(
            inputs.uSkyLut!.value,
            terms.texture,
            null,
            offset.set(0, 0, next),
          );
        }
        renderer.setRenderTarget(atlas, next);
        renderer.render(scene, flat);
      });
    } finally {
      renderer.info.autoReset = autoReset;
    }
    if (end === SKY_STRIPS) {
      previous = cut ? next : current;
      current = next;
    }
    strip = end % SKY_STRIPS;
    cut = pending = false;
    publish();
  };
  return {
    draw,
    uniforms,
    release,
    advance(broken = false) {
      cut ||= broken;
      pending = true;
    },
    dispose() {
      release();
      quad.geometry.dispose();
      bake.dispose();
    },
  };
}

/** All views of one atmosphere sample the same published moments, including the lighting probe. */
export function createSkyDome(
  inputs: SkyInputs,
  radius: number,
  acquire: AcquireSkyMap,
  fillTable: (renderer: THREE.WebGLRenderer) => void,
) {
  const map = createDirectionalSky(inputs, acquire);
  const material = createSkyDomeMaterial(map.uniforms);
  const envMaterial = createSkyMaterial(map.uniforms);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 16), material);
  sky.geometry.addEventListener('dispose', map.dispose);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  sky.onBeforeRender = (renderer) => {
    fillTable(renderer);
    map.draw(renderer);
  };
  envMaterial.onBeforeRender = (renderer) => map.draw(renderer);
  return {
    sky,
    envMaterial,
    inputs,
    advance: map.advance,
    release: map.release,
    dispose(): void {
      sky.geometry.dispose();
      material.dispose();
      envMaterial.dispose();
    },
  };
}
