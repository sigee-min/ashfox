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
import { withRenderState } from './adapter';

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

// Only entry requests a first draw. The pooled ID proxies can be reused
// before link completion, so retain the original buffers through the mesh.
export const entryIdDraws = new WeakMap<THREE.Object3D, Map<THREE.Material, THREE.Mesh>>();

export class RegionalLinkError extends Error {}

type RegionalProgram = {
  readonly program?: WebGLProgram;
  readonly usedTimes?: number;
  getUniforms(): unknown;
};

// A WebGL program can belong to several materials and overlapping tile waits.
const verifiedLinks = new WeakSet<WebGLProgram>();

function verifyRegionalLink(renderer: THREE.WebGLRenderer, entry: RegionalProgram, poll = false) {
  const { program } = entry;
  if (!program || entry.usedTimes === 0 || verifiedLinks.has(program)) return true;
  const gl = renderer.getContext();
  if (poll && !gl.getProgramParameter(program, COMPLETION_STATUS)) return false;
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const logs = [gl.getProgramInfoLog(program)];
    for (const shader of gl.getAttachedShaders(program) ?? [])
      logs.push(gl.getShaderInfoLog(shader));
    throw new RegionalLinkError('Shader link failed: ' + logs.filter(Boolean).join('\n'));
  }
  // Three reads all three logs on first reflection. Only skip its duplicate
  // diagnostics for this verified program, never across a draw or an await.
  const { debug } = renderer;
  const previous = debug.checkShaderErrors;
  try {
    debug.checkShaderErrors = false;
    entry.getUniforms();
    verifiedLinks.add(program);
  } finally {
    debug.checkShaderErrors = previous;
  }
  return true;
}

// Without parallel shader completion queries, let the command stream reach a fence
// before asking for final link status. Never wait on a GPU command on this thread.
async function waitForRegionalCommands(gl: WebGL2RenderingContext, current: () => boolean) {
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) throw new RegionalLinkError('Could not queue shader completion fence');
  try {
    gl.flush();
    while (current()) {
      await new Promise((resolve) => setTimeout(resolve));
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.WAIT_FAILED) throw new RegionalLinkError('Shader completion fence failed');
      if (status !== gl.TIMEOUT_EXPIRED) return;
    }
  } finally {
    gl.deleteSync(fence);
  }
}

function collectWorldPrograms(
  renderer: THREE.WebGLRenderer,
  entries: Set<RegionalProgram>,
  materials: Iterable<THREE.Material>,
) {
  for (const material of materials) {
    const { programs } = renderer.properties.get(material) as {
      programs?: Map<string, RegionalProgram>;
    };
    for (const program of programs?.values() ?? []) entries.add(program);
  }
}

/** A private pass that must draw immediately cannot wait for another animation frame. */
export function verifyWorldPrograms(
  renderer: THREE.WebGLRenderer,
  materials: Iterable<THREE.Material>,
) {
  const entries = new Set<RegionalProgram>();
  collectWorldPrograms(renderer, entries, materials);
  for (const entry of entries) verifyRegionalLink(renderer, entry);
}

// Three polls each material's current program. Overlapping warmups can settle out of order.
const passLinks = new WeakMap<THREE.Material, Set<Promise<void>>>();

export function disposeWorldPassMaterial(material: THREE.Material) {
  const pending = passLinks.get(material);
  if (pending?.size) void Promise.allSettled(pending).then(() => material.dispose());
  else material.dispose();
}

/** Private pass scenes can swap their quad material as soon as compileAsync returns. */
export function compileWorldPass(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) {
  const ready = renderer.compileAsync(scene, camera);
  const entries = new Set<RegionalProgram>();
  const linked = ready.then(() => {
    for (const entry of entries) verifyRegionalLink(renderer, entry);
  });
  scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const materials = [object.material].flat();
    collectWorldPrograms(renderer, entries, materials);
    for (const material of materials) {
      const pending = passLinks.get(material) ?? new Set<Promise<void>>();
      passLinks.set(material, pending);
      pending.add(linked);
      const release = () => pending.delete(linked);
      void linked.then(release, release);
    }
  });
  return linked;
}

// Snapshot the lights before the pending entry root is hidden.
function regionalPrimeScene(scene: THREE.Scene, shadow: THREE.WebGLRenderTarget) {
  const stage = new THREE.Scene();
  stage.matrixWorldAutoUpdate = false;
  stage.environment = scene.environment;
  stage.fog = scene.fog;
  scene.traverseVisible((light) => {
    if (!(light instanceof THREE.Light)) return;
    // A PCF sampler requires a comparison texture even before the first cascade.
    if (light instanceof THREE.DirectionalLight && light.castShadow && !light.shadow.map) {
      const sun = light.clone(false);
      sun.shadow.map = shadow;
      stage.children.push(sun);
    } else stage.children.push(light);
  });
  return stage;
}

/** Link completion need not mean that the driver has built a pipeline. Submit
 * one triangle with the real vertex buffers and the pass's color and depth formats.
 * Keep the host scene, shadow updates and temporal passes out of this draw. */
function primeRegionalSurface(
  renderer: THREE.WebGLRenderer,
  stage: THREE.Scene,
  camera: THREE.Camera,
  mesh: THREE.Mesh,
  target: THREE.WebGLRenderTarget,
  material: THREE.Material,
) {
  stage.children.push(mesh);
  const { geometry, frustumCulled, material: original } = mesh;
  const { start, count } = geometry.drawRange;
  const instances = mesh instanceof THREE.InstancedMesh ? mesh : undefined;
  const size = instances?.count;
  const { autoUpdate, needsUpdate } = renderer.shadowMap;
  withRenderState(renderer, () => {
    try {
      renderer.shadowMap.autoUpdate = renderer.shadowMap.needsUpdate = false;
      renderer.setRenderTarget(target);
      geometry.setDrawRange(start, 3);
      if (instances) instances.count = 1;
      mesh.material = material;
      mesh.frustumCulled = false;
      renderer.render(stage, camera);
    } finally {
      renderer.shadowMap.autoUpdate = autoUpdate;
      renderer.shadowMap.needsUpdate = needsUpdate;
      geometry.setDrawRange(start, count);
      if (instances) instances.count = size!;
      mesh.material = original;
      mesh.frustumCulled = frustumCulled;
      stage.children.pop();
    }
  });
}

class RegionalPrograms {
  private readonly depths = new Map<string, THREE.MeshDepthMaterial>();
  /** A shadow map is a render target, so its programs write linear colour without tone mapping. */
  private readonly target = new THREE.WebGLRenderTarget(1, 1);
  private batch = new Set<RegionalProgram>();
  private readonly firstDraw = new Map<RegionalProgram, () => void>();
  private hdr?: THREE.WebGLRenderTarget;
  private shadow?: THREE.WebGLRenderTarget;

  prime(holder: THREE.Object3D, camera: THREE.Camera): void {
    const { renderer, scene } = this;
    if (!this.shadow) {
      const depthTexture = new THREE.DepthTexture(1, 1);
      if (renderer.shadowMap.type === THREE.PCFShadowMap)
        depthTexture.compareFunction = THREE.LessEqualCompare;
      this.shadow = new THREE.WebGLRenderTarget(1, 1, { depthTexture });
      renderer.initRenderTarget(this.shadow);
    }
    const stage = regionalPrimeScene(scene, this.shadow);
    this.hdr ??= new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      depthTexture: new THREE.DepthTexture(1, 1),
    });
    const shadowStage = regionalPrimeScene(scene, this.shadow);
    shadowStage.fog = null;
    entryIdDraws.set(holder, new Map());
    holder.traverseVisible((mesh) => {
      if (!(mesh instanceof THREE.Mesh) || Array.isArray(mesh.material)) return;
      const { material } = mesh;
      if (material instanceof THREE.MeshStandardMaterial)
        this.schedule(stage, camera, mesh, material, this.hdr!);
      if (renderer.shadowMap.enabled && mesh.castShadow && material.visible)
        this.schedule(shadowStage, camera, mesh, this.depthOf(mesh, material), this.shadow!);
    });
  }

  primeIds(holder: THREE.Object3D, camera: THREE.Camera) {
    const draws = entryIdDraws.get(holder);
    if (!draws) return;
    entryIdDraws.delete(holder);
    const stage = new THREE.Scene();
    stage.matrixWorldAutoUpdate = false;
    for (const [material, mesh] of draws)
      this.schedule(stage, camera, mesh, material, this.shadow!);
  }

  private schedule(
    stage: THREE.Scene,
    camera: THREE.Camera,
    mesh: THREE.Mesh,
    material: THREE.Material,
    target: THREE.WebGLRenderTarget,
  ) {
    const { currentProgram } = this.renderer.properties.get(material) as {
      currentProgram?: RegionalProgram;
    };
    if (!currentProgram || this.firstDraw.has(currentProgram)) return;
    this.firstDraw.set(currentProgram, () =>
      primeRegionalSurface(this.renderer, stage, camera, mesh, target, material),
    );
  }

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
          if (!material.defines?.ASHFOX_OPEN_AIR) return;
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
    if (materials) collectWorldPrograms(this.renderer, this.batch, materials);
  }

  /** Quality changes replace live materials synchronously, even between two draws. */
  finish(): void {
    const pending = this.batch;
    this.batch = new Set();
    for (const entry of pending) verifyRegionalLink(this.renderer, entry);
  }

  /** Seal just this mount, including shared programs whose earlier mount is still waiting. */
  linked(current: () => boolean = () => true): Promise<void> | undefined {
    const pending = this.batch;
    if (!pending.size) return;
    this.batch = new Set();
    const gl = this.renderer.getContext();
    const poll = this.renderer.extensions.has('KHR_parallel_shader_compile');
    const check = (): boolean => {
      if (this.signal.aborted || !current()) return true;
      if (gl.isContextLost()) throw new RegionalLinkError('Context lost during shader link');
      for (const entry of pending) {
        if (!verifyRegionalLink(this.renderer, entry, poll)) continue;
        pending.delete(entry);
        const draw = this.firstDraw.get(entry);
        this.firstDraw.delete(entry);
        if (draw && entry.usedTimes !== 0) draw();
      }
      return pending.size === 0;
    };
    if (!poll)
      return waitForRegionalCommands(
        gl as WebGL2RenderingContext,
        () => !this.signal.aborted && current(),
      ).then(() => {
        check();
      });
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
    this.firstDraw.clear();
    this.shadow?.dispose();
    this.hdr?.dispose();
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
