import * as THREE from 'three';
import type { LookQualitySpec } from '../../spec/look';
import { threeAdapter } from './adapter';
import { setReceiverPass } from './worldSsr';
import { setPostDefine } from './worldPostDraw';
import { WorldSunCascades, type WorldVolumeLighting } from './worldVolume';

type ParticleMesh = THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
const particleGroups = new WeakMap<THREE.Scene, Set<THREE.Group>>();

/** A life controller can be mounted before its world joins a scene. */
export class ParticleMembership {
  private scene: THREE.Scene | null = null;
  constructor(private readonly group: THREE.Group) {}

  update(): void {
    let root: THREE.Object3D = this.group;
    while (root.parent) root = root.parent;
    const scene = root instanceof THREE.Scene ? root : null;
    if (scene === this.scene) return;
    this.dispose();
    if (!scene) return;
    this.scene = scene;
    let groups = particleGroups.get(scene);
    if (!groups) {
      groups = new Set();
      particleGroups.set(scene, groups);
    }
    groups.add(this.group);
  }

  dispose(): void {
    if (this.scene) particleGroups.get(this.scene)?.delete(this.group);
    this.scene = null;
  }
}

function particleVisible(group: THREE.Group, scene: THREE.Scene): boolean {
  for (let p: THREE.Object3D | null = group; p; p = p.parent) {
    if (!p.visible) return false;
    if (p === scene) return true;
  }
  return false;
}

export class WorldParticlePass {
  private readonly layer = new THREE.Scene();
  private readonly proxies = new WeakMap<ParticleMesh, ParticleMesh>();
  private readonly sources: ParticleMesh[] = [];
  private readonly cascades: WorldSunCascades;
  private readonly positions: THREE.Vector4[];
  private readonly powers: THREE.Vector4[];
  private readonly pos = new THREE.Vector3();
  private readonly sun = new THREE.Color();
  private readonly uniforms;
  private readonly view = new THREE.Matrix4();

  constructor(private readonly tier: LookQualitySpec) {
    this.layer.matrixWorldAutoUpdate = false;
    this.cascades = new WorldSunCascades(tier);
    this.positions = Array.from({ length: tier.maxPointLights }, () => new THREE.Vector4());
    this.powers = this.positions.map(() => new THREE.Vector4());
    this.uniforms = {
      ...this.cascades.uniforms,
      uParticleDepth: { value: null as THREE.DepthTexture | null },
      uParticleProjectionInverse: { value: new THREE.Matrix4() },
      uParticleSun: { value: this.sun },
      uParticleLightCount: { value: 0 },
      uParticleLights: { value: this.positions },
      uParticlePowers: { value: this.powers },
      uParticlePost: { value: false },
    };
  }

  private readonly collect = (light: THREE.PointLight): void => {
    const index = this.uniforms.uParticleLightCount.value;
    if (index >= this.positions.length || light.intensity <= 0) return;
    const p = this.pos.setFromMatrixPosition(light.matrixWorld).applyMatrix4(this.view);
    const c = light.color;
    this.positions[index]!.set(p.x, p.y, p.z, light.distance);
    this.powers[index]!.set(
      c.r * light.intensity,
      c.g * light.intensity,
      c.b * light.intensity,
      light.decay,
    );
    this.uniforms.uParticleLightCount.value++;
  };

  hide(scene: THREE.Scene, camera: THREE.Camera): void {
    const tier: LookQualitySpec = this.tier;
    if (!tier.ambientSoft) return;
    const groups = particleGroups.get(scene);
    if (!groups) return;
    for (const group of groups) {
      if (!particleVisible(group, scene)) continue;
      for (const child of group.children) {
        if (!child.visible || !child.layers.test(camera.layers)) continue;
        this.sources.push(child as ParticleMesh);
        child.visible = false;
      }
    }
  }

  private bind(mesh: ParticleMesh): void {
    const material = mesh.material;
    if (material.uniforms.uParticlePost !== this.uniforms.uParticlePost) {
      Object.assign(material.uniforms, this.uniforms);
      material.defines.ASHFOX_PARTICLE_LIGHTS = this.tier.maxPointLights;
      material.defines.ASHFOX_PARTICLE_CASCADES = this.tier.csmCascades;
      material.needsUpdate = true;
    }
    setPostDefine(material, 'ASHFOX_SHADOW_COMPARE', this.cascades.compare);
    // Draw only the active buckets. Share geometry and material without traversing the world again.
    let proxy = this.proxies.get(mesh);
    if (!proxy) {
      proxy = new THREE.Mesh(mesh.geometry, material);
      proxy.frustumCulled = false;
      proxy.matrixAutoUpdate = false;
      proxy.matrixWorldAutoUpdate = false;
      this.proxies.set(mesh, proxy);
    }
    this.layer.add(proxy);
    proxy.geometry = mesh.geometry;
    proxy.material = material;
    proxy.layers.mask = mesh.layers.mask;
    proxy.renderOrder = mesh.renderOrder;
    proxy.matrixWorld.copy(mesh.matrixWorld);
  }

  draw(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    target: THREE.WebGLRenderTarget,
    lighting: WorldVolumeLighting | undefined,
    opaque: THREE.WebGLRenderTarget,
  ): void {
    if (!this.sources.length) return;
    const tier: LookQualitySpec = this.tier;
    this.view.copy(camera.matrixWorldInverse);
    this.uniforms.uParticleLightCount.value = 0;
    this.sun.setScalar(0);
    if (lighting && tier.ambientLit) {
      lighting.forEachPointLight(this.collect);
      this.sun.copy(lighting.sunColor).multiplyScalar(lighting.sunPower);
    }
    this.cascades.sync(
      lighting && tier.ambientLit && lighting.sunPower > 0 && renderer.shadowMap.enabled
        ? lighting.csm
        : null,
      camera,
    );
    this.uniforms.uParticleProjectionInverse.value.copy(camera.projectionMatrixInverse);
    this.uniforms.uParticleDepth.value = opaque.depthTexture;
    this.uniforms.uParticlePost.value = true;
    this.layer.fog = scene.fog;
    for (const source of this.sources) this.bind(source);
    setReceiverPass(this.layer, true);
    threeAdapter().renderer.drawResolvedColor(
      renderer,
      target,
      this.layer,
      camera,
      opaque.depthTexture!,
    );
  }

  restore(): void {
    if (!this.sources.length) return;
    setReceiverPass(this.layer, false);
    for (const mesh of this.sources) mesh.visible = true;
    this.sources.length = 0;
    this.layer.clear();
    this.layer.fog = null;
    this.uniforms.uParticlePost.value = false;
    this.uniforms.uParticleDepth.value = null;
    this.cascades.uniforms.tSunDepth.value.fill(null);
  }
}
