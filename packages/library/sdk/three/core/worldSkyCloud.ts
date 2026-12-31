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
    if (key === 'uSkyLut' || key.startsWith('uAshfox')) continue;
    const value = uniform.value;
    to[key] = { value: value?.clone ? value.clone() : value };
  }
}

// A cut can return to a completed layer. Compare the frozen inputs, including the table's
// physical parameters, without relying on a mutable texture handle.
function matchesSkyInputs(frozen: SkyInputs, inputs: SkyInputs) {
  if (frozen.uTime!.value !== inputs.uTime!.value) return false;
  return Object.entries(frozen).every(([key, { value }]) => {
    const next = inputs[key]!.value;
    // Wind advects the field by elapsed time times speed.
    if (key === 'uCloudWindSpeed')
      return value * frozen.uTime!.value === next * inputs.uTime!.value;
    if (value instanceof Float32Array) return value.every((v, i) => v === next[i]);
    return value?.equals ? value.equals(next) : value === next;
  });
}

export function createSkyMapTargets(tableWidth: number, tableHeight: number) {
  const atlas = skySlices(SKY_SIDE, SKY_SIDE);
  const terms = skySlices(tableWidth, tableHeight);
  const pages = Array.from({ length: 3 }, () => ({ inputs: {} as SkyInputs, complete: false }));
  return {
    atlas,
    terms,
    current: 0,
    pages,
    find(inputs: SkyInputs) {
      return pages.findIndex((page) => page.complete && matchesSkyInputs(page.inputs, inputs));
    },
    invalidate() {
      for (const page of pages) page.complete = false;
    },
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

// A renderer may have several live views. Copy a matching layer on the GPU so each
// view can rotate its own pages without pinning another view or sharing mutable storage.
const liveSkyMaps = new WeakMap<THREE.WebGLRenderer, Set<SkyMapLease['value']>>();

function copySkyLayer(
  renderer: THREE.WebGLRenderer,
  target: SkyMapLease['value'],
  inputs: SkyInputs,
  offset: THREE.Vector3,
) {
  for (const source of liveSkyMaps.get(renderer)!) {
    if (source === target) continue;
    const layer = source.find(inputs);
    if (layer < 0) continue;
    const region = new THREE.Box3(
      new THREE.Vector3(0, 0, layer),
      new THREE.Vector3(SKY_SIDE, SKY_SIDE, layer + 1),
    );
    renderer.copyTextureToTexture(source.atlas.texture, target.atlas.texture, region, offset);
    return true;
  }
  return false;
}

function createSkyPageWriter(inputs: SkyInputs, common: SkyInputs) {
  const bakeSlice = { value: 0 };
  const bake = createSkyMapMaterial({
    ...common,
    uSkySlice: bakeSlice,
    uSkyLut: inputs.uSkyLut!,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bake);
  quad.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(quad);
  const flat = new THREE.OrthographicCamera();
  const offset = new THREE.Vector3();
  const write = (
    renderer: THREE.WebGLRenderer,
    target: SkyMapLease['value'],
    strip: number,
    cut: boolean,
  ) => {
    const { atlas, terms, pages, current } = target;
    const next = (current + 1) % pages.length;
    const page = pages[next]!;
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
          page.complete = false;
          captureSkyInputs(inputs, page.inputs);
          Object.assign(bake.uniforms, page.inputs);
          bakeSlice.value = next;
          renderer.initRenderTarget(terms);
          renderer.copyTextureToTexture(
            inputs.uSkyLut!.value,
            terms.texture,
            null,
            offset.set(0, 0, next),
          );
        }
        // A texture copy changes the GL framebuffer too. Bind the layer so the
        // enclosing pass restores the caller's target on either path.
        renderer.setRenderTarget(atlas, next);
        if (cut && copySkyLayer(renderer, target, inputs, offset)) return;
        renderer.render(scene, flat);
      });
    } finally {
      renderer.info.autoReset = autoReset;
    }
    page.complete = end === SKY_STRIPS;
    if (page.complete) target.current = next;
    return end % SKY_STRIPS;
  };
  return {
    write,
    dispose() {
      quad.geometry.dispose();
      bake.dispose();
    },
  };
}

function createDirectionalSky(inputs: SkyInputs, acquire: AcquireSkyMap) {
  let targets: SkyMapLease | undefined;
  const slice = { value: 0 };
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
  const pass = createSkyPageWriter(inputs, common);
  let previous = 0,
    strip = 0;
  let cut = true,
    pending = true;
  let owner: THREE.WebGLRenderer | undefined;
  const invalidate = () => {
    targets?.value.invalidate();
    cut = pending = true;
  };
  const release = () => {
    owner?.domElement?.removeEventListener('webglcontextlost', invalidate);
    if (targets) liveSkyMaps.get(owner!)!.delete(targets.value);
    owner = undefined;
    targets?.release();
    targets = undefined;
    uniforms.uSkyMap.value = common.uSkyTerms.value = null;
    invalidate();
  };
  const publish = () => {
    const { pages, current } = targets!.value;
    cut = pending = false;
    const t = strip / SKY_STRIPS;
    const a = pages[previous]!.inputs,
      b = pages[current]!.inputs;
    slice.value = previous + (previous === current ? 0 : t);
    uniforms.uSunDir.value.lerpVectors(a.uSunDir!.value, b.uSunDir!.value, t).normalize();
    uniforms.uDirectNormal.value.lerpColors(a.uDirectNormal!.value, b.uDirectNormal!.value, t);
    uniforms.uZenith.value.lerpColors(a.uZenith!.value, b.uZenith!.value, t);
  };
  const draw = (renderer: THREE.WebGLRenderer) => {
    if (owner !== renderer) {
      release();
      owner = renderer;
      owner.domElement?.addEventListener('webglcontextlost', invalidate);
    }
    if (!pending) return;
    // A clear view reads the elevation table directly, without a directional atlas.
    if (!inputs.uHasClouds!.value) {
      slice.value = -1;
      uniforms.uSunDir.value.copy(inputs.uSunDir!.value);
      uniforms.uDirectNormal.value.copy(inputs.uDirectNormal!.value);
      uniforms.uZenith.value.copy(inputs.uZenith!.value);
      pending = false;
      cut = true;
      return;
    }
    if (!targets) {
      targets = acquire(renderer);
      const live = liveSkyMaps.get(renderer) ?? new Set();
      live.add(targets.value);
      liveSkyMaps.set(renderer, live);
      uniforms.uSkyMap.value = targets.value.atlas.texture;
      common.uSkyTerms.value = targets.value.terms.texture;
    }
    const { current } = targets.value;
    if (cut || (!strip && previous === current)) {
      const ready = targets.value.find(inputs);
      if (ready >= 0) {
        previous = targets.value.current = ready;
        strip = 0;
        return publish();
      }
    }
    strip = pass.write(renderer, targets.value, strip, cut);
    if (!strip) previous = cut ? targets.value.current : current;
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
      pass.dispose();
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
