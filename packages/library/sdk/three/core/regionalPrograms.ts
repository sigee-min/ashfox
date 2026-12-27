/**
 * Starts the programs of new objects before a frame draws them, and tells when they are linked.
 *
 * Owner: three/core. Guarantees: a program is made for the lights and shadows of the scene that is
 * drawn, so no frame links it a second time, and a wait ends once nothing is left to link, whatever
 * was disposed or lost meanwhile.
 *
 * The wait does not use `compileAsync`, which throws from its own timer when a material it waits
 * for is disposed, as happens to a load that is cancelled or overtaken.
 */
import * as THREE from 'three';

/** `COMPLETION_STATUS_KHR` of `KHR_parallel_shader_compile`: whether a link has ended. */
const COMPLETION_STATUS = 0x91b1;

/** The side three's shadow pass draws of a material that states no `shadowSide`. */
const SHADOW_SIDE = {
  [THREE.FrontSide]: THREE.BackSide,
  [THREE.BackSide]: THREE.FrontSide,
  [THREE.DoubleSide]: THREE.DoubleSide,
};

type Surface = THREE.Material & {
  map?: THREE.Texture | null;
  alphaMap?: THREE.Texture | null;
};

export class RegionalLinkError extends Error {}

type RegionalProgram = {
  readonly program?: WebGLProgram;
  readonly usedTimes?: number;
  getUniforms?(): unknown;
};

class RegionalPrograms {
  private readonly depths = new Map<string, THREE.MeshDepthMaterial>();
  /** A shadow map is a render target, so its programs write linear colour without tone mapping. */
  private readonly target = new THREE.WebGLRenderTarget(1, 1);
  private batch = new Set<RegionalProgram>();

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly signal: AbortSignal,
  ) {}

  /** Starts the programs that draw `holder`, and the depth of its casters in the sun's shadow. */
  start(holder: THREE.Object3D, camera: THREE.Camera, linear = false): void {
    const { renderer } = this;
    if (linear) {
      const target = renderer.getRenderTarget();
      const face = renderer.getActiveCubeFace();
      const mip = renderer.getActiveMipmapLevel();
      try {
        renderer.setRenderTarget(this.target);
        this.surface(holder, camera);
      } finally {
        renderer.setRenderTarget(target, face, mip);
      }
    } else this.surface(holder, camera);
    if (renderer.shadowMap.enabled) this.startDepth(holder, camera);
  }

  surface(holder: THREE.Object3D, camera: THREE.Camera) {
    const { renderer, scene } = this;
    // Already mounted. Gather the lights from the scene only, without compiling the host's meshes.
    const batch = new THREE.Group();
    batch.visible = false;
    batch.children.push(holder);
    this.track(renderer.compile(batch, camera, scene));
  }

  /** An exterior batch can become a room batch when its first door opens.
   * Compile the same material in that state before any instance changes rooms. */
  prepareRooms(holder: THREE.Object3D, camera: THREE.Camera) {
    const batch = new THREE.Group();
    const saved = new Map<THREE.MeshStandardMaterial, THREE.MeshStandardMaterial['defines']>();
    const { renderer } = this;
    const target = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace();
    const mip = renderer.getActiveMipmapLevel();
    try {
      holder.traverse((mesh) => {
        if (!(mesh instanceof THREE.InstancedMesh)) return;
        const { material } = mesh;
        if (!(material instanceof THREE.MeshStandardMaterial)) return;
        if (!saved.has(material)) {
          if (!material.defines?.ASHFOX_OPEN_AIR) {
            // Resizing a furnished batch rebinds the atmosphere on the base
            // material. Prepare that form before the GI hook is installed.
            if (mesh.userData.ashfoxStillInstances && !material.defines?.ASHFOX_HAS_SKY_ACCESS)
              batch.children.push(mesh);
            return;
          }
          saved.set(material, material.defines);
          material.defines = { ...material.defines };
          delete material.defines.ASHFOX_OPEN_AIR;
        }
        batch.children.push(mesh);
      });
      if (!batch.children.length) return;
      renderer.setRenderTarget(this.target);
      this.track(renderer.compile(batch, camera, this.scene));
    } finally {
      for (const [material, defines] of saved) {
        material.defines = defines;
        material.needsUpdate = true;
      }
      if (batch.children.length) renderer.setRenderTarget(target, face, mip);
    }
  }

  /** One material may have both front and back passes or more than one instancing variant. */
  track(materials: Iterable<THREE.Material> | undefined): void {
    if (!materials) return;
    for (const material of materials) {
      const { programs } = this.renderer.properties.get(material) as {
        programs?: Map<string, RegionalProgram>;
      };
      for (const program of programs?.values() ?? []) this.batch.add(program);
    }
  }

  /** Seal just this mount, including shared programs whose earlier mount is still waiting. */
  linked(current: () => boolean = () => true): Promise<void> | undefined {
    const pending = this.batch;
    if (!pending.size) return;
    this.batch = new Set();
    const gl = this.renderer.getContext();
    // Without completion queries leave status and reflection to Three.
    if (!this.renderer.extensions.has('KHR_parallel_shader_compile')) return;
    const check = (): boolean => {
      if (this.signal.aborted || !current()) return true;
      if (gl.isContextLost()) throw new RegionalLinkError('Context lost during shader link');
      for (const entry of pending) {
        const { program } = entry;
        if (!program || entry.usedTimes === 0) {
          pending.delete(entry);
          continue;
        }
        if (!gl.getProgramParameter(program, COMPLETION_STATUS)) continue;
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
          throw new RegionalLinkError('Shader link failed: ' + gl.getProgramInfoLog(program));
        }
        // Resolve lazy uniform and attribute locations once the driver reports completion.
        entry.getUniforms?.();
        pending.delete(entry);
      }
      return pending.size === 0;
    };
    try {
      if (check()) return;
    } catch (error) {
      return Promise.reject(error);
    }
    return (async () => {
      do {
        await new Promise((resolve) => setTimeout(resolve));
      } while (!check());
    })();
  }

  dispose(): void {
    for (const depth of this.depths.values()) depth.dispose();
    this.target.dispose();
  }

  private startDepth(holder: THREE.Object3D, camera: THREE.Camera): void {
    const { renderer, scene, target } = this;
    const casters = this.castersOf(holder);
    const was = renderer.getRenderTarget();
    const [face, mip] = [renderer.getActiveCubeFace(), renderer.getActiveMipmapLevel()];
    const { fog } = scene;
    // The shadow pass draws without the fog of the scene.
    scene.fog = null;
    renderer.setRenderTarget(target);
    try {
      this.track(renderer.compile(casters, camera, scene));
    } finally {
      scene.fog = fog;
      renderer.setRenderTarget(was, face, mip);
    }
  }

  /** A stand-in for each caster, wearing the depth material the shadow pass draws it with. */
  private castersOf(holder: THREE.Object3D): THREE.Group {
    const casters = new THREE.Group();
    holder.traverse((object) => {
      const mesh = object as THREE.InstancedMesh & { readonly isSkinnedMesh?: boolean };
      if (!mesh.isMesh || !mesh.castShadow) return;
      for (const surface of [mesh.material].flat() as Surface[]) {
        if (!surface.visible) continue;
        const depth = this.depthOf(mesh, surface);
        if (mesh.isInstancedMesh) {
          const instanced = new THREE.InstancedMesh(mesh.geometry, depth, 1);
          instanced.instanceColor = mesh.instanceColor;
          casters.add(instanced);
        } else {
          const Kind = mesh.isSkinnedMesh ? THREE.SkinnedMesh : THREE.Mesh;
          casters.add(new Kind(mesh.geometry, depth));
        }
      }
    });
    return casters;
  }

  /** Carries what the shadow pass sets on a depth material before it draws `surface` with it. */
  private depthOf(caster: THREE.Mesh, surface: Surface): THREE.Material {
    const side = surface.shadowSide ?? SHADOW_SIDE[surface.side];
    const alphaTest = surface.alphaToCoverage ? 0.5 : surface.alphaTest;
    const { map = null, alphaMap = null } = surface;
    let depth = caster.customDepthMaterial as THREE.MeshDepthMaterial | undefined;
    if (!depth) {
      const key = `${side} ${alphaTest} ${Boolean(map)} ${Boolean(alphaMap)}`;
      depth = this.depths.get(key);
      if (!depth) this.depths.set(key, (depth = new THREE.MeshDepthMaterial()));
    }
    return Object.assign(depth, { side, alphaTest, map, alphaMap });
  }
}

export const createRegionalPrograms = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  signal: AbortSignal,
) => new RegionalPrograms(renderer, scene, signal);
