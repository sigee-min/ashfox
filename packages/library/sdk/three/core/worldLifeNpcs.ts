import { crowdBindingError, GAME_WIRE_LIMITS } from '../../spec/gameManifest';
import { worldNpcFile, type WorldModelBinding, type WorldNpcFileKind } from '../../spec/lifeModels';
import * as THREE from 'three';
import type { AshfoxTemplate } from './assets';
import { collectHandGrips } from './armIk';
import { collectAnchors } from './helpers';
import { createCrowdGroup } from './crowd';
import type { AshfoxCrowdHandle, AshfoxCrowdMeta } from './types';
import { lifeHash, lifeWithinReach, type LifeGroundPoint, type LifeWalker } from './worldLifeWalk';

const NPC_WORK = new Set(['browse', 'chores', 'draw_water', 'forage', 'smith', 'tend_field']);

function deriveLanternOffset(template: AshfoxTemplate, archetype: string): THREE.Vector3 {
  const { grips } = collectHandGrips(collectAnchors(template.scene));
  const held = [...grips.values()].find(
    (g) => g.mount.parent?.userData.ashfox?.attachment === 'held',
  );
  if (!held)
    throw new Error(`Ashfox world NPC "${archetype}" needs a held grip socket to carry a lantern.`);
  return template.scene.worldToLocal(held.mount.getWorldPosition(new THREE.Vector3()));
}

/** One loaded animated model: its template GLB and its baked crowd BAT. */
export interface AshfoxWorldNpcAsset {
  readonly template: AshfoxTemplate;
  readonly crowd: AshfoxCrowdMeta;
  readonly batWords: Uint16Array;
}

/** The archetypes one world references; the life controller that receives it releases it. */
export interface AshfoxWorldNpcKit {
  readonly archetypes: ReadonlyMap<string, AshfoxWorldNpcAsset>;
  readonly vehicles: ReadonlyMap<string, AshfoxTemplate>;
  release(): void;
}

/** How `npcs/<archetype>.*` sidecars are resolved, fetched and turned into templates. */
export interface AshfoxWorldNpcLoader {
  readonly resolve: (manifestRelPath: string) => string;
  /** Invoked unbound, so the host's own `fetch` can be passed as is. */
  readonly fetchFn: typeof fetch;
  readonly acquire: (url: string) => Promise<AshfoxTemplate>;
  readonly release: (template: AshfoxTemplate, url: string) => void;
}

async function fetchNpcSidecar(
  loader: AshfoxWorldNpcLoader,
  archetype: string,
  file: WorldNpcFileKind,
): Promise<Response> {
  const path = worldNpcFile(archetype, file);
  // Called without a receiver: a host `fetch` invoked as `loader.fetchFn(...)` is an illegal invocation.
  const { fetchFn } = loader;
  const res = await fetchFn(loader.resolve(path));
  if (!res.ok) throw new Error(`Ashfox world NPC sidecar ${path} is missing (HTTP ${res.status})`);
  return res;
}

async function loadNpcAsset(
  loader: AshfoxWorldNpcLoader,
  archetype: string,
  actions: WorldModelBinding['actions'],
): Promise<AshfoxWorldNpcAsset & { readonly url: string }> {
  const [metaRes, batRes] = await Promise.all([
    fetchNpcSidecar(loader, archetype, 'batMeta'),
    fetchNpcSidecar(loader, archetype, 'bat'),
  ]);
  const meta = (await metaRes.json()) as Omit<AshfoxCrowdMeta, 'texture' | 'meta'>;
  if (meta.schemaVersion !== GAME_WIRE_LIMITS.crowdBatVersion)
    throw new Error(`Unsupported BAT schemaVersion for ${archetype}`);
  const crowd: AshfoxCrowdMeta = {
    ...meta,
    texture: worldNpcFile(archetype, 'bat'),
    meta: worldNpcFile(archetype, 'batMeta'),
  };
  const error = crowdBindingError(crowd, archetype);
  if (error !== null) throw new Error(error);
  const missing = Object.keys(actions).find(
    (action) => crowd.clips[action]?.clipId !== actions[action],
  );
  if (missing) throw new Error(`Ashfox world NPC ${archetype} BAT has no "${missing}" clip`);
  const batWords = new Uint16Array(await batRes.arrayBuffer());
  const expectedWords = crowd.width * crowd.height * (GAME_WIRE_LIMITS.crowdBatBytesPerTexel / 2);
  if (batWords.length < expectedWords)
    throw new Error(`Ashfox world NPC ${archetype} BAT texture is truncated`);
  const url = loader.resolve(worldNpcFile(archetype, 'glb'));
  return { template: await loader.acquire(url), crowd, batWords, url };
}

/**
 * Loads animated models and vehicle templates selected by `worldModelBinding`. A missing sidecar or clip
 * fails the whole load closed, after returning whatever templates were already acquired.
 */
export async function loadWorldNpcKit(
  models: readonly WorldModelBinding[],
  loader: AshfoxWorldNpcLoader,
): Promise<AshfoxWorldNpcKit> {
  const settled = await Promise.allSettled(
    models.map(async ({ id, actions }) => {
      if (Object.keys(actions).length) return { id, ...(await loadNpcAsset(loader, id, actions)) };
      const url = loader.resolve(worldNpcFile(id, 'glb'));
      return { id, template: await loader.acquire(url), url };
    }),
  );
  const loaded = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
  let isReleased = false;
  const release = (): void => {
    if (isReleased) return;
    isReleased = true;
    for (const asset of loaded) loader.release(asset.template, asset.url);
  };
  const failure = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failure) {
    release();
    throw failure.reason;
  }
  const animated = new Map<string, AshfoxWorldNpcAsset>();
  const vehicles = new Map<string, AshfoxTemplate>();
  for (const asset of loaded) {
    if ('crowd' in asset) animated.set(asset.id, asset);
    else vehicles.set(asset.id, asset.template);
  }
  return { archetypes: animated, vehicles, release };
}

function npcAction(w: LifeWalker): string {
  if (w.sit > 0.5) return 'sit';
  if (w.activity === 'walk') return 'walk';
  return NPC_WORK.has(w.activity) ? 'work' : 'idle';
}

const NPC_SCRATCH = {
  matrix: new THREE.Matrix4(),
  turn: new THREE.Quaternion(),
  scale: new THREE.Vector3(),
  up: new THREE.Vector3(0, 1, 0),
};

/** All residents of one archetype share one BAT crowd: no per-resident clone or mixer. */
class NpcTroupe {
  readonly handle: AshfoxCrowdHandle;
  private readonly clips: string[];
  private readonly hidden: Uint8Array;

  constructor(
    readonly archetype: string,
    asset: AshfoxWorldNpcAsset,
    readonly walkers: readonly LifeWalker[],
    parent: THREE.Object3D,
  ) {
    const { template, crowd, batWords } = asset;
    this.handle = createCrowdGroup(
      `life_${archetype}`,
      template,
      crowd,
      batWords,
      walkers.length,
      parent,
      { defaultClip: 'idle' },
    );
    this.handle.root.userData.ashfoxRole = 'life_npc';
    for (const mesh of this.handle.meshes) {
      Object.assign(mesh.userData, { ashfoxRole: 'life_npc', ashfoxCastShadow: true });
      mesh.raycast = () => {};
    }
    walkers.forEach((w, i) => {
      const shade = (n: number): number => 0.84 + lifeHash(w.id, n) * 0.16;
      this.handle.setInstanceColor(i, shade(3), shade(4), shade(5));
    });
    this.hidden = new Uint8Array(walkers.length);
    this.clips = new Array<string>(walkers.length);
  }

  /** Poses every resident; whoever is indoors or out of reach collapses to scale 0. */
  draw(dt: number, viewer: LifeGroundPoint | undefined, reach: number): boolean {
    const s = NPC_SCRATCH;
    let isAnyoneOut = false;
    for (let i = 0; i < this.walkers.length; i += 1) {
      const w = this.walkers[i]!;
      const size = lifeWithinReach(w, viewer, reach) ? w.shown : 0;
      const clip = npcAction(w);
      if (clip !== this.clips[i]) {
        if (!this.handle.play(i, clip, { phase: lifeHash(w.id, 7) * 2 }))
          throw new Error(`Ashfox world NPC ${this.archetype} is missing clip "${clip}"`);
        this.clips[i] = clip;
      }
      if (size === 0 && this.hidden[i]) continue;
      this.hidden[i] = Number(size === 0);
      if (size > 0) isAnyoneOut = true;
      s.turn.setFromAxisAngle(s.up, w.heading);
      s.scale.setScalar(size);
      this.handle.setMatrix(i, s.matrix.compose(w.visualPosition, s.turn, s.scale));
    }
    this.handle.root.visible = isAnyoneOut;
    this.handle.update(dt);
    return isAnyoneOut;
  }
}

/** Warm handheld lanterns for medieval night walkers, pooled in one instanced draw. */
function createNpcLanterns(capacity: number): THREE.InstancedMesh {
  const geometry = new THREE.BoxGeometry(0.12, 0.16, 0.12);
  const glow = new THREE.Color(2.2, 1.35, 0.42);
  const material = new THREE.MeshBasicMaterial({ color: glow, toneMapped: false });
  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, capacity));
  mesh.name = 'ashfoxWorldLife_lanterns';
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.userData.ashfoxCastShadow = false;
  mesh.raycast = () => {};
  mesh.count = 0;
  return mesh;
}

/** Every world resident as a skinned, textured showcase humanoid driven by its `LifeWalker`. */
export class LifeNpcs {
  readonly group = new THREE.Group();
  private readonly troupes: readonly NpcTroupe[];
  private readonly lanterns: THREE.InstancedMesh;
  private readonly lanternCarriers: readonly {
    readonly walker: LifeWalker;
    readonly carry: string;
    readonly offset: THREE.Vector3;
  }[];
  private readonly lanternPos = new THREE.Vector3();

  constructor(
    residents: readonly {
      readonly walker: LifeWalker;
      readonly archetype: string;
      readonly carry: string;
    }[],
    kit: AshfoxWorldNpcKit,
  ) {
    this.group.name = 'ashfoxWorldLife_npcs';
    const archetypes = [...new Set(residents.map((r) => r.archetype))].sort();
    const missing = archetypes.find((a) => !kit.archetypes.has(a));
    if (missing) throw new Error(`Ashfox world NPC archetype "${missing}" is not loaded`);
    const troupes: NpcTroupe[] = [];
    const offsetByArchetype = new Map<string, THREE.Vector3>();
    try {
      for (const a of archetypes) {
        const walkers = residents.filter((r) => r.archetype === a).map((r) => r.walker);
        const troupe = new NpcTroupe(a, kit.archetypes.get(a)!, walkers, this.group);
        troupes.push(troupe);
        if (residents.some((r) => r.archetype === a && r.carry !== 'none'))
          offsetByArchetype.set(a, deriveLanternOffset(kit.archetypes.get(a)!.template, a));
      }
    } catch (err) {
      for (const troupe of troupes) troupe.handle.dispose();
      throw err;
    }
    this.troupes = troupes;
    this.lanternCarriers = residents
      .filter((r) => r.carry !== 'none')
      .map((r) => ({ ...r, offset: offsetByArchetype.get(r.archetype)! }));
    this.lanterns = createNpcLanterns(this.lanternCarriers.length);
    this.group.add(this.lanterns);
  }

  draw(dt: number, viewer: LifeGroundPoint | undefined, reach: number, lanternLevel: number): void {
    for (let i = 0; i < this.troupes.length; i += 1) this.troupes[i]!.draw(dt, viewer, reach);
    this.drawLanterns(viewer, reach, lanternLevel);
  }

  private drawLanterns(viewer: LifeGroundPoint | undefined, reach: number, level: number): void {
    const s = NPC_SCRATCH;
    let lit = 0;
    for (let i = 0; level > 0.5 && i < this.lanternCarriers.length; i += 1) {
      const { walker: w, carry, offset } = this.lanternCarriers[i]!;
      const isCarried = carry === 'dusk' || level > 0.85 || (i & 1) === 0;
      if (!isCarried || w.shown <= 0 || w.sit > 0.5 || !lifeWithinReach(w, viewer, reach)) continue;
      s.turn.setFromAxisAngle(s.up, w.heading);
      this.lanternPos.copy(offset).applyQuaternion(s.turn).add(w.visualPosition);
      s.scale.setScalar(w.shown);
      this.lanterns.setMatrixAt(lit, s.matrix.compose(this.lanternPos, s.turn, s.scale));
      lit += 1;
    }
    this.lanterns.count = lit;
    this.lanterns.visible = lit > 0;
    this.lanterns.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    for (const troupe of this.troupes) troupe.handle.dispose();
    this.lanterns.geometry.dispose();
    (this.lanterns.material as THREE.Material).dispose();
    this.lanterns.dispose();
    this.group.removeFromParent();
    this.group.clear();
  }
}
