import * as THREE from 'three';
import type { PointShadowBounds } from '../../spec/pointShadows';
import type { ThreeCsm } from './adapter';
import {
  ensureTargetFramebuffer,
  withDepthBlitState,
  withRenderPassState,
} from './depthSurface/index';
import { createShadowCasterIndex } from './shadowCasters';
import { refreshWorldTransform } from './worldFrame';

export const distantSunViews = new WeakSet<THREE.Camera>();
const sunRevisions = new WeakMap<THREE.DirectionalLightShadow, number>();

export function sunDepthRevision(shadow: THREE.DirectionalLightShadow): number {
  return sunRevisions.get(shadow) ?? 0;
}

function advanceSunDepth(shadow: THREE.DirectionalLightShadow) {
  sunRevisions.set(shadow, sunDepthRevision(shadow) + 1);
}

function copySunDepth(
  renderer: THREE.WebGLRenderer,
  src: THREE.WebGLRenderTarget,
  dst: THREE.WebGLRenderTarget,
) {
  const read = ensureTargetFramebuffer(renderer, src);
  const draw = ensureTargetFramebuffer(renderer, dst);
  if (!read || !draw) throw new Error('Sun shadow depth attachment unavailable');
  const gl = renderer.getContext() as WebGL2RenderingContext;
  withDepthBlitState(renderer, gl, read, draw, () => {
    gl.blitFramebuffer(
      0,
      0,
      src.width,
      src.height,
      0,
      0,
      dst.width,
      dst.height,
      gl.DEPTH_BUFFER_BIT,
      gl.NEAREST,
    );
  });
}

// Keep native shadow material selection, skinning, layers and off-camera culling.
// The flat lists borrow objects without reparenting them or visiting descendants twice.
function drawSunCasters(
  renderer: THREE.WebGLRenderer,
  light: THREE.DirectionalLight,
  pass: THREE.Scene,
  camera: THREE.Camera,
  base?: THREE.WebGLRenderTarget,
) {
  const { shadow } = light;
  const update = shadow.updateMatrices;
  const children = new Map<THREE.Object3D, THREE.Object3D[]>();
  try {
    for (const object of pass.children) {
      if (!object.children.length) continue;
      children.set(object, object.children);
      object.children = [];
    }
    // Three clears its target immediately before updating the light matrices.
    if (base)
      shadow.updateMatrices = function (source) {
        update.call(this, source);
        copySunDepth(renderer, base, this.map as THREE.WebGLRenderTarget);
      };
    renderer.shadowMap.needsUpdate = true;
    shadow.needsUpdate = true;
    renderer.shadowMap.render([light], pass, camera);
  } finally {
    shadow.updateMatrices = update;
    shadow.needsUpdate = false;
    for (const [object, list] of children) object.children = list;
  }
}

class SunSplit {
  readonly coverage = new THREE.Box3();
  private base?: THREE.WebGLRenderTarget;
  private composed = false;
  private map: THREE.RenderTarget | null = null;
  private filter?: THREE.ShadowMapType;
  constructor(readonly light: THREE.DirectionalLight) {}

  invalidate() {
    this.map = null;
  }

  dispose() {
    this.base?.dispose();
    this.base = undefined;
    this.invalidate();
    const { shadow } = this.light;
    shadow.dispose();
    shadow.map = shadow.mapPass = null;
  }

  touches(box: THREE.Box3) {
    return this.map && this.light.shadow.getFrustum().intersectsBox(box);
  }

  resize() {
    const { shadow } = this.light;
    const { map, mapSize } = shadow;
    if (!map || (map.width === mapSize.x && map.height === mapSize.y)) return;
    this.coverage.makeEmpty();
    this.dispose();
  }

  private saveDepth(renderer: THREE.WebGLRenderer, map: THREE.WebGLRenderTarget) {
    this.base ??= new THREE.WebGLRenderTarget(map.width, map.height, {
      format: THREE.RedFormat,
      depthTexture: new THREE.DepthTexture(map.width, map.height, map.depthTexture!.type),
    });
    copySunDepth(renderer, map, this.base);
  }

  private drawStatic(renderer: THREE.WebGLRenderer, fixed: THREE.Scene, camera: THREE.Camera) {
    const { shadow } = this.light;
    const bind = renderer.setRenderTarget;
    try {
      // Three's horizontal variance blur clears the original depth. Take it when
      // Three leaves the caster target for the first blur pass.
      if (renderer.shadowMap.type === THREE.VSMShadowMap)
        renderer.setRenderTarget = (target, face, mip) => {
          if (
            target &&
            target === shadow.mapPass &&
            shadow.map instanceof THREE.WebGLRenderTarget
          ) {
            renderer.setRenderTarget = bind;
            this.saveDepth(renderer, shadow.map);
          }
          bind.call(renderer, target, face, mip);
        };
      drawSunCasters(renderer, this.light, fixed, camera);
    } finally {
      renderer.setRenderTarget = bind;
    }
  }

  render(
    renderer: THREE.WebGLRenderer,
    camera: THREE.Camera,
    fixed: THREE.Scene,
    moving: THREE.Scene,
  ) {
    const { shadow } = this.light;
    const type = renderer.shadowMap.type;
    if (shadow.map && type !== this.filter) this.dispose();
    const stale =
      !this.map ||
      this.map !== shadow.map ||
      !renderer.properties.has(this.map) ||
      (this.composed && !renderer.properties.has(this.base!));
    if (stale) {
      this.invalidate();
      this.drawStatic(renderer, fixed, camera);
      this.composed = false;
      this.filter = type;
    }
    const map = shadow.map;
    if (!(map instanceof THREE.WebGLRenderTarget)) return;
    const overlay = moving.children.some(
      (mesh) => !mesh.frustumCulled || shadow.getFrustum().intersectsObject(mesh),
    );
    if (!stale && !overlay && !this.composed) return;
    this.invalidate();
    if (overlay || (this.composed && type === THREE.VSMShadowMap)) {
      if (!this.composed && type !== THREE.VSMShadowMap) this.saveDepth(renderer, map);
      drawSunCasters(renderer, this.light, moving, camera, this.base);
    } else if (this.composed) copySunDepth(renderer, this.base!, map);
    this.composed = overlay;
    this.map = shadow.map;
    advanceSunDepth(shadow);
  }
}

export class WorldCascades {
  private readonly origin = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly direction = new THREE.Vector3();
  private readonly basis = new THREE.Matrix4();
  private readonly inverse = new THREE.Matrix4();
  private readonly cameraToLight = new THREE.Matrix4();
  private readonly lastProjection = new THREE.Matrix4();
  private readonly corner = new THREE.Vector3();
  private readonly bounds = new THREE.Box3();
  private readonly splits: SunSplit[] = [];
  private readonly casters = createShadowCasterIndex('sun');
  private readonly fixed = new THREE.Scene();
  private readonly moving = new THREE.Scene();
  private recenter = false;

  constructor(private readonly renderer?: THREE.WebGLRenderer) {}

  attach(csm: ThreeCsm, scene: THREE.Scene) {
    const { renderer } = this;
    renderer?.domElement?.addEventListener('webglcontextlost', this.releaseMaps);
    for (const light of csm.lights) this.splits.push(new SunSplit(light));
    const near = csm.lights[0]!.shadow;
    const update = near.updateMatrices.bind(near);
    for (const split of this.splits.slice(1)) {
      distantSunViews.add(split.light.shadow.camera);
      split.light.shadow.autoUpdate = !renderer;
    }
    // At this point Three has updated the whole scene, including animated casters,
    // and has a live render state. Finish far maps before it binds the light uniforms.
    near.updateMatrices = (light) => {
      if (renderer && this.splits.length > 1) this.renderFar(renderer, scene, csm.camera);
      update(light);
      advanceSunDepth(near);
    };
  }

  private readonly releaseMaps = () => {
    for (const split of this.splits) split.dispose();
  };

  dispose() {
    this.renderer?.domElement?.removeEventListener('webglcontextlost', this.releaseMaps);
    this.releaseMaps();
    this.splits.length = 0;
    this.casters.clear();
    this.lastProjection.identity();
  }

  private invalidateBounds(bounds?: PointShadowBounds) {
    if (!bounds) return;
    this.bounds.min.fromArray(bounds.min);
    this.bounds.max.fromArray(bounds.max);
    for (const split of this.splits) if (split.touches(this.bounds)) split.invalidate();
  }

  private renderFar(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) {
    const entries = this.casters.collect(
      scene,
      camera,
      (before, after, kind) => {
        if (kind === 'dynamic') return;
        this.invalidateBounds(before);
        this.invalidateBounds(after);
      },
      renderer.shadowMap.type === THREE.VSMShadowMap,
    );
    for (const { caster, dynamic } of entries)
      (dynamic ? this.moving : this.fixed).children.push(caster);
    const { needsUpdate, type } = renderer.shadowMap;
    try {
      withRenderPassState(renderer, () => {
        for (let i = 1; i < this.splits.length; i++)
          this.splits[i]!.render(renderer, camera, this.fixed, this.moving);
      });
    } finally {
      renderer.shadowMap.needsUpdate = needsUpdate;
      renderer.shadowMap.type = type;
      this.fixed.children.length = this.moving.children.length = 0;
    }
  }

  still(camera: THREE.Camera) {
    if (!this.lastProjection.equals(camera.projectionMatrix)) this.resetCoverage(camera);
    this.recenter = true;
  }

  private resetCoverage(camera: THREE.Camera) {
    this.lastProjection.copy(camera.projectionMatrix);
    for (const split of this.splits) split.coverage.makeEmpty();
  }

  update(csm: ThreeCsm, camera: THREE.Camera): void {
    refreshWorldTransform(camera);
    const shadows = this.renderer?.shadowMap;
    if (shadows && !shadows.autoUpdate) shadows.needsUpdate = true;
    if (csm.camera !== camera || !this.lastProjection.equals(camera.projectionMatrix)) {
      csm.camera = camera;
      csm.updateFrustums();
      this.resetCoverage(camera);
    }
    if (!this.direction.equals(csm.lightDirection)) {
      this.direction.copy(csm.lightDirection);
      this.basis.lookAt(this.origin, this.direction, this.up);
      this.inverse.copy(this.basis).invert();
      this.resetCoverage(camera);
    }
    this.cameraToLight.multiplyMatrices(this.inverse, camera.matrixWorld);
    for (let i = 0; i < this.splits.length; i++) {
      const { near, far } = csm.frustums[i]!.vertices;
      const box = this.bounds.makeEmpty();
      for (let j = 0; j < 4; j++) {
        box.expandByPoint(this.corner.copy(near[j]!).applyMatrix4(this.cameraToLight));
        box.expandByPoint(this.corner.copy(far[j]!).applyMatrix4(this.cameraToLight));
      }
      const split = this.splits[i]!;
      split.resize();
      if (!i || this.recenter || !split.coverage.containsBox(box)) this.place(csm, split, box);
    }
    this.recenter = false;
  }

  private place(csm: ThreeCsm, split: SunSplit, box: THREE.Box3) {
    const { light, coverage } = split;
    const camera = light.shadow.camera;
    const spanW = Math.abs(camera.right - camera.left);
    const spanH = Math.abs(camera.top - camera.bottom);
    const width = spanW / light.shadow.mapSize.x;
    const height = spanH / light.shadow.mapSize.y;
    const center = box.getCenter(this.corner);
    const cx = Math.floor(center.x / width) * width;
    const cy = Math.floor(center.y / height) * height;
    const cz = Math.round((box.max.z + csm.lightMargin) / width) * width;
    center.set(cx, cy, cz).applyMatrix4(this.basis);
    if (!coverage.isEmpty() && light.position.equals(center)) return;
    split.invalidate();
    light.position.copy(center);
    light.target.position.copy(center).add(this.direction);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
    const texel = Math.max(width, height);
    light.shadow.bias = -Math.max(0.00005, (texel * 0.85) / Math.max(camera.far - camera.near, 1));
    light.shadow.normalBias = texel * 1.1;
    coverage.min.set(cx - spanW / 2 + width, cy - spanH / 2 + height, cz - camera.far + width);
    coverage.max.set(cx + spanW / 2 - width, cy + spanH / 2 - height, cz - camera.near);
  }
}
