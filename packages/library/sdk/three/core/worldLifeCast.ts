import * as THREE from 'three';
import { WORLD_FAUNA_CLIPS, WORLD_FLOCK_MODEL, WORLD_LIVESTOCK } from '../../spec/lifeModels';
import { createCrowdGroup } from './crowd';
import type { AshfoxCrowdHandle } from './types';
import type { AshfoxWorldBirdFlock } from './worldLife';
import type { AshfoxWorldNpcKit } from './worldLifeNpcs';
import { lifeHash, lifeWithinReach, type LifeGroundPoint, type LifeWalker } from './worldLifeWalk';

type Species = keyof typeof WORLD_FAUNA_CLIPS;
const FAUNA_SCALE: Record<Species, number> = {
  [WORLD_LIVESTOCK.poultry]: 0.44,
  [WORLD_LIVESTOCK.largeGrazer]: 1.22,
  [WORLD_LIVESTOCK.smallGrazer]: 0.84,
  [WORLD_FLOCK_MODEL]: 0.42,
};

function flight(flock: AshfoxWorldBirdFlock, i: number) {
  const phase = lifeHash(flock.id, i * 3);
  const radius = flock.radius * (0.55 + phase * 0.45);
  const speed =
    ((lifeHash(flock.id, -1) < 0.5 ? -1 : 1) * (3.2 + lifeHash(flock.id, i * 3 + 1))) /
    Math.max(radius, 1);
  return {
    flock,
    radius,
    speed,
    phase: phase * Math.PI * 2,
    height: lifeHash(flock.id, i * 3 + 2) * 5,
    level: 0,
  };
}
type Flight = ReturnType<typeof flight>;

class FaunaCrowd {
  readonly handle: AshfoxCrowdHandle;
  private readonly clips: Int8Array;
  private readonly matrix = new THREE.Matrix4();
  private readonly turn = new THREE.Quaternion();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly scale = new THREE.Vector3();
  private readonly pos = new THREE.Vector3();
  private time = 0;
  private snap = true;

  constructor(
    private readonly species: Species,
    private readonly walkers: readonly LifeWalker[],
    private readonly birds: readonly Flight[],
    kit: AshfoxWorldNpcKit | undefined,
    parent: THREE.Group,
  ) {
    const asset = kit?.archetypes.get(species);
    if (!asset) throw new Error('Missing world life model ' + species);
    const count = walkers.length + birds.length;
    this.handle = createCrowdGroup(
      'life_' + species,
      asset.template,
      asset.crowd,
      asset.batWords,
      count,
      parent,
      { defaultClip: WORLD_FAUNA_CLIPS[species][0] },
    );
    if (
      this.handle.meshes.length !== 1 ||
      Array.isArray(this.handle.meshes[0]!.material) ||
      !this.handle.meshes[0]!.customDepthMaterial
    ) {
      this.handle.dispose();
      throw new Error('World fauna must bake one skinned surface per model: ' + species);
    }
    this.clips = new Int8Array(count).fill(-1);
    for (const mesh of this.handle.meshes) {
      mesh.name = species === WORLD_FLOCK_MODEL ? 'ashfoxWorldBirds' : 'ashfoxWorldLife_' + species;
      mesh.raycast = () => {};
      mesh.userData.ashfoxCastShadow = true;
    }
    for (let i = 0; i < count; i++) {
      const id = walkers[i]?.id ?? birds[i]!.flock.id;
      const shade = 0.67 + lifeHash(id, i) * 0.33;
      this.handle.setInstanceColor(
        i,
        shade,
        shade * (0.85 + lifeHash(id, i + 1) * 0.15),
        shade * (0.7 + lifeHash(id, i + 2) * 0.3),
      );
    }
  }

  private pose(
    i: number,
    position: THREE.Vector3,
    yaw: number,
    size: number,
    clip: number,
    phase: number,
  ) {
    this.turn.setFromAxisAngle(this.up, yaw + Math.PI);
    this.scale.setScalar(size * FAUNA_SCALE[this.species]);
    this.handle.setMatrix(i, this.matrix.compose(position, this.turn, this.scale));
    if (this.clips[i] === clip) return;
    this.clips[i] = clip;
    this.handle.play(i, WORLD_FAUNA_CLIPS[this.species][clip]!, { phase });
  }

  private fly(b: Flight, i: number, stage: string, wind: LifeGroundPoint, blend: number) {
    const angle = b.phase + this.time * b.speed;
    const wave = Math.sin(b.phase + this.time * 0.5);
    const [x, y, z] = b.flock.center;
    this.pos.set(
      x + Math.cos(angle) * b.radius + wind.x * wave,
      y + b.height + wave,
      z + Math.sin(angle) * b.radius + wind.z * wave,
    );
    const target = b.flock.stages.includes(stage) ? 1 : 0;
    b.level += (target - b.level) * blend;
    if (b.level < 0.001) b.level = 0;
    this.pose(
      i,
      this.pos,
      -angle + (b.speed < 0 ? Math.PI : 0),
      b.level,
      wave > 0 ? 1 : 0,
      b.phase,
    );
    return b.level > 0;
  }

  draw(
    dt: number,
    stage: string,
    viewer: LifeGroundPoint | undefined,
    reach: number,
    wind: LifeGroundPoint,
  ) {
    let visible = false;
    this.time += dt;
    const blend = this.snap ? 1 : 1 - Math.exp(-dt / 1.5);
    for (let i = 0; i < this.birds.length; i++)
      if (this.fly(this.birds[i]!, i, stage, wind, blend)) visible = true;
    for (let i = 0; i < this.walkers.length; i++) {
      const w = this.walkers[i]!;
      const size = lifeWithinReach(w, viewer, reach) ? w.shown : 0;
      this.pose(
        i,
        w.visualPosition,
        w.heading,
        size,
        w.activity === 'walk' ? 0 : 1,
        lifeHash(w.id, 7),
      );
      if (size > 0) visible = true;
    }
    this.snap = false;
    for (const mesh of this.handle.meshes) mesh.visible = visible;
    this.handle.update(dt);
  }

  reset() {
    this.time = 0;
    this.snap = true;
    this.clips.fill(-1);
  }
}

export class LifeCast {
  private readonly groups: FaunaCrowd[] = [];
  constructor(
    animals: readonly LifeWalker[],
    flocks: readonly AshfoxWorldBirdFlock[],
    kit: AshfoxWorldNpcKit | undefined,
    parent: THREE.Group,
  ) {
    try {
      const species = new Set(animals.map((w) => w.role));
      for (const id of species) {
        if (!Object.hasOwn(WORLD_FAUNA_CLIPS, id) || id === WORLD_FLOCK_MODEL)
          throw new Error('Invalid livestock ' + id);
        this.groups.push(
          new FaunaCrowd(
            id as Species,
            animals.filter((w) => w.role === id),
            [],
            kit,
            parent,
          ),
        );
      }
      const birds = flocks.flatMap((f) => Array.from({ length: f.count }, (_, i) => flight(f, i)));
      if (birds.length) this.groups.push(new FaunaCrowd(WORLD_FLOCK_MODEL, [], birds, kit, parent));
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  draw(
    dt: number,
    stage: string,
    viewer: LifeGroundPoint | undefined,
    reach: number,
    wind: LifeGroundPoint,
  ) {
    for (const group of this.groups) group.draw(dt, stage, viewer, reach, wind);
  }
  reset() {
    for (const group of this.groups) group.reset();
  }
  dispose() {
    for (const group of this.groups) group.handle.dispose();
  }
}
